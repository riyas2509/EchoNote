/**
 * tests/test_ws4_migration_plan.ts
 *
 * Phase 1.1 — Legacy Plaintext Credential Migration Verification Tests
 * NOTE: Uses in-memory Firestore mocks (NOT live Firestore or Emulator) to deterministically
 * test all migration, conflict-preservation, error-handling, and cleanup paths.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { runLegacyCredentialMigration } from '../scripts/migrate-legacy-org-secrets.ts';

function isDeleteSentinel(v: any): boolean {
  if (!v || typeof v !== 'object') return false;
  if (v === FieldValue.delete()) return true;
  return v.constructor?.name === 'DeleteTransform' || v._methodName === 'FieldValue.delete';
}

interface MockHooks {
  failWriteOnPath?: string;
  failReadOnPath?: string;
  failReadAfterCount?: number;
  readCounts?: Map<string, number>;
  onBeforeTransaction?: (store: Map<string, any>) => void;
}

class MockDocRef {
  constructor(
    private store: Map<string, any>,
    public path: string,
    public id: string,
    private hooks: MockHooks = {}
  ) {}

  async get() {
    if (this.hooks.failReadOnPath && this.path.includes(this.hooks.failReadOnPath)) {
      const count = (this.hooks.readCounts?.get(this.path) || 0) + 1;
      this.hooks.readCounts?.set(this.path, count);
      if (this.hooks.failReadAfterCount === undefined || count > this.hooks.failReadAfterCount) {
        throw new Error(`Simulated read failure on ${this.path}`);
      }
    }
    const data = this.store.get(this.path);
    return {
      exists: data !== undefined,
      id: this.id,
      ref: this,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }

  async set(data: any, opts?: { merge?: boolean }) {
    if (this.hooks.failWriteOnPath && this.path.includes(this.hooks.failWriteOnPath)) {
      throw new Error(`Simulated write failure on ${this.path}`);
    }
    const existing = opts?.merge ? this.store.get(this.path) || {} : {};
    this.store.set(this.path, { ...structuredClone(existing), ...structuredClone(data) });
  }

  async update(patch: Record<string, any>) {
    if (this.hooks.failWriteOnPath && this.path.includes(this.hooks.failWriteOnPath)) {
      throw new Error(`Simulated update failure on ${this.path}`);
    }
    const existing = this.store.get(this.path);
    if (!existing) throw new Error(`Document not found: ${this.path}`);
    const next = structuredClone(existing);
    for (const [k, v] of Object.entries(patch)) {
      const parts = k.split('.');
      let cur = next;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      if (isDeleteSentinel(v)) {
        delete cur[leaf];
      } else {
        cur[leaf] = structuredClone(v);
      }
    }
    this.store.set(this.path, next);
  }

  collection(subName: string) {
    return new MockCollectionRef(this.store, `${this.path}/${subName}`, this.hooks);
  }
}

class MockCollectionRef {
  constructor(
    private store: Map<string, any>,
    private colPath: string,
    private hooks: MockHooks = {}
  ) {}

  doc(id: string) {
    return new MockDocRef(this.store, `${this.colPath}/${id}`, id, this.hooks);
  }

  async get() {
    const prefix = `${this.colPath}/`;
    const docs: any[] = [];
    for (const [docPath, data] of this.store.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const rest = docPath.slice(prefix.length);
      if (rest.includes('/')) continue;
      const ref = new MockDocRef(this.store, docPath, rest, this.hooks);
      docs.push({ id: rest, exists: true, ref, data: () => structuredClone(data) });
    }
    return { empty: docs.length === 0, size: docs.length, docs };
  }
}

function createMockDb(seed: Record<string, any>, hooks: MockHooks = {}) {
  const store = new Map<string, any>(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  const resolvedHooks: MockHooks = { ...hooks, readCounts: new Map<string, number>() };
  return {
    _store: store,
    collection: (name: string) => new MockCollectionRef(store, name, resolvedHooks) as any,
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      if (resolvedHooks.onBeforeTransaction) {
        resolvedHooks.onBeforeTransaction(store);
      }
      const pendingWrites: Array<() => Promise<void>> = [];
      const tx = {
        get: (ref: MockDocRef) => ref.get(),
        update: (ref: MockDocRef, patch: Record<string, any>) => {
          pendingWrites.push(() => ref.update(patch));
        },
        set: (ref: MockDocRef, data: any, opts?: { merge?: boolean }) => {
          pendingWrites.push(() => ref.set(data, opts));
        },
      };
      const result = await fn(tx);
      for (const write of pendingWrites) {
        await write();
      }
      return result;
    },
  } as any;
}

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
  }
}

async function main() {
  console.log('\n================================================================================');
  console.log('🔑 PHASE 1.1: LEGACY CREDENTIAL MIGRATION TESTS (IN-MEMORY FIRESTORE MOCK)');
  console.log('================================================================================');

  await check('1. Missing destination: copy, verify equality, cleanup only when explicitly requested', async () => {
    const db = createMockDb({
      'organizations/org_1': {
        id: 'org_1',
        securitySettings: {
          googleClientSecret: 'g_sec_1',
          microsoftClientSecret: 'ms_sec_1',
          apiKeys: [{ id: 'k1', label: 'Key 1', key: 'en_live_viewer_abc123', role: 'Viewer', status: 'active' }],
        },
      },
    });

    // Execute WITHOUT cleanup first
    const r1 = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: false });
    assert.equal(r1[0].verifiedOAuthSecrets, true);
    assert.equal(r1[0].verifiedApiKeys, 1);
    assert.equal(r1[0].cleanedPlaintextFields, false);
    assert.equal(db._store.get('organizations/org_1/securitySecrets/sso_oauth').googleClientSecret, 'g_sec_1');
    assert.equal(db._store.get('organizations/org_1').securitySettings.googleClientSecret, 'g_sec_1');

    // Execute WITH cleanup
    const r2 = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.equal(r2[0].cleanedGoogleSecret, true);
    assert.equal(r2[0].cleanedMicrosoftSecret, true);
    assert.equal(r2[0].cleanedApiKeys, true);
    assert.equal(db._store.get('organizations/org_1').securitySettings.googleClientSecret, undefined);
    assert.equal(db._store.get('organizations/org_1').securitySettings.microsoftClientSecret, undefined);
    assert.equal(db._store.get('organizations/org_1').securitySettings.apiKeys, undefined);
  });

  await check('2. Existing destination with identical value: verifies safely and cleans up cleanly', async () => {
    const db = createMockDb({
      'organizations/org_2': {
        id: 'org_2',
        securitySettings: { googleClientSecret: 'g_same_val' },
      },
      'organizations/org_2/securitySecrets/sso_oauth': {
        googleClientSecret: 'g_same_val',
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.equal(reports[0].conflicts.length, 0);
    assert.equal(reports[0].verifiedGoogleSecret, true);
    assert.equal(reports[0].cleanedGoogleSecret, true);
    assert.equal(db._store.get('organizations/org_2').securitySettings.googleClientSecret, undefined);
  });

  await check('3. Existing destination with conflicting value: reports conflict, preserves both destination & legacy source', async () => {
    const db = createMockDb({
      'organizations/org_3': {
        id: 'org_3',
        securitySettings: { googleClientSecret: 'legacy_old_secret' },
      },
      'organizations/org_3/securitySecrets/sso_oauth': {
        googleClientSecret: 'newer_rotated_secret',
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.ok(reports[0].conflicts.includes('googleClientSecret'));
    assert.equal(reports[0].verifiedGoogleSecret, false);
    assert.equal(reports[0].cleanedGoogleSecret, false);
    assert.equal(db._store.get('organizations/org_3/securitySecrets/sso_oauth').googleClientSecret, 'newer_rotated_secret');
    assert.equal(db._store.get('organizations/org_3').securitySettings.googleClientSecret, 'legacy_old_secret');
  });

  await check('4. Destination write/read failure: no cleanup occurs', async () => {
    const db = createMockDb(
      {
        'organizations/org_4': {
          id: 'org_4',
          securitySettings: { googleClientSecret: 'g_fail_secret' },
        },
      },
      { failWriteOnPath: 'securitySecrets/sso_oauth' }
    );

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.equal(reports[0].verifiedGoogleSecret, false);
    assert.equal(reports[0].cleanedPlaintextFields, false);
    assert.equal(db._store.get('organizations/org_4').securitySettings.googleClientSecret, 'g_fail_secret');
  });

  await check('5. One verified credential and one conflicted credential: cleans up ONLY the verified field', async () => {
    const db = createMockDb({
      'organizations/org_5': {
        id: 'org_5',
        securitySettings: {
          googleClientSecret: 'g_match',
          microsoftClientSecret: 'ms_legacy_conflict',
        },
      },
      'organizations/org_5/securitySecrets/sso_oauth': {
        microsoftClientSecret: 'ms_newer_dest',
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.equal(reports[0].verifiedGoogleSecret, true);
    assert.equal(reports[0].verifiedMicrosoftSecret, false);
    assert.equal(reports[0].cleanedGoogleSecret, true);
    assert.equal(reports[0].cleanedMicrosoftSecret, false);
    assert.equal(db._store.get('organizations/org_5/securitySecrets/sso_oauth').googleClientSecret, 'g_match');
    assert.equal(db._store.get('organizations/org_5/securitySecrets/sso_oauth').microsoftClientSecret, 'ms_newer_dest');
    assert.equal(db._store.get('organizations/org_5').securitySettings.googleClientSecret, undefined);
    assert.equal(db._store.get('organizations/org_5').securitySettings.microsoftClientSecret, 'ms_legacy_conflict');
  });

  await check('6. Legacy API key collision with existing destination record: does not delete source key unless hash matches', async () => {
    const db = createMockDb({
      'organizations/org_6': {
        id: 'org_6',
        securitySettings: {
          apiKeys: [{ id: 'k_collide', label: 'Legacy', key: 'en_live_legacy_abc', role: 'Viewer', status: 'active' }],
        },
      },
      'organizations/org_6/apiKeys/k_collide': {
        id: 'k_collide',
        keyHash: crypto.createHash('sha256').update('en_live_different_secret').digest('hex'),
        status: 'active',
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    assert.ok(reports[0].conflicts.includes('apiKey:k_collide'));
    assert.equal(reports[0].verifiedApiKeys, 0);
    assert.equal(reports[0].cleanedApiKeys, false);
    assert.equal(db._store.get('organizations/org_6').securitySettings.apiKeys.length, 1);
  });

  await check('7. Dry-run remains strictly read-only', async () => {
    const db = createMockDb({
      'organizations/org_7': {
        id: 'org_7',
        securitySettings: {
          googleClientSecret: 'g_dry',
          apiKeys: [{ id: 'k_dry', label: 'Dry', key: 'en_live_dry_123', role: 'Viewer', status: 'active' }],
        },
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: true, cleanupPlaintext: true });
    assert.equal(reports[0].mode, 'dry-run');
    assert.equal(reports[0].cleanedPlaintextFields, false);
    assert.equal(db._store.get('organizations/org_7/securitySecrets/sso_oauth'), undefined);
    assert.equal(db._store.get('organizations/org_7/apiKeys/k_dry'), undefined);
    assert.equal(db._store.get('organizations/org_7').securitySettings.googleClientSecret, 'g_dry');
  });

  await check('8. Legacy API-key status handling: active & revoked preserved; disabled/unknown/missing fail closed and block cleanup', async () => {
    const db = createMockDb({
      'organizations/org_8a': {
        id: 'org_8a',
        securitySettings: {
          apiKeys: [
            { id: 'k_active', label: 'Active', key: 'en_live_active_1', role: 'Admin', status: 'active' },
            { id: 'k_revoked', label: 'Revoked', key: 'en_live_revoked_1', role: 'Viewer', status: 'revoked' },
          ],
        },
      },
      'organizations/org_8b': {
        id: 'org_8b',
        securitySettings: {
          apiKeys: [
            { id: 'k_good', label: 'Good', key: 'en_live_good_1', role: 'Viewer', status: 'active' },
            { id: 'k_disabled', label: 'Disabled', key: 'en_live_dis_1', role: 'Admin', status: 'disabled' },
            { id: 'k_inactive', label: 'Inactive', key: 'en_live_inact_1', role: 'Admin', status: 'inactive' },
            { id: 'k_unknown', label: 'Unknown', key: 'en_live_unk_1', role: 'Admin', status: 'mystery_status' },
            { id: 'k_missing', label: 'Missing', key: 'en_live_miss_1', role: 'Admin' },
            { id: 'k_malformed', label: 'Malformed', key: 'en_live_mal_1', role: 'Admin', status: 123 },
          ],
        },
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    const r8a = reports.find((r) => r.organizationId === 'org_8a')!;
    assert.equal(r8a.verifiedApiKeys, 2);
    assert.equal(r8a.cleanedApiKeys, true);
    assert.equal(db._store.get('organizations/org_8a/apiKeys/k_active').status, 'active');
    assert.equal(db._store.get('organizations/org_8a/apiKeys/k_revoked').status, 'revoked');
    assert.equal(db._store.get('organizations/org_8a').securitySettings.apiKeys, undefined);

    const r8b = reports.find((r) => r.organizationId === 'org_8b')!;
    assert.equal(r8b.verifiedApiKeys, 1, 'Only the explicitly active key should verify');
    assert.equal(r8b.cleanedApiKeys, false, 'Cleanup must be blocked when any key has unsupported status');
    for (const badId of ['k_disabled', 'k_inactive', 'k_unknown', 'k_missing', 'k_malformed']) {
      assert.ok(r8b.conflicts.includes(`apiKey:${badId}:unsupported_status`), `Expected conflict for ${badId}`);
      assert.equal(db._store.get(`organizations/org_8b/apiKeys/${badId}`), undefined, `${badId} must not be activated`);
    }
    assert.equal(db._store.get('organizations/org_8b').securitySettings.apiKeys.length, 6, 'Legacy array must be preserved');
  });

  await check('9. OAuth destination read failure (initial and post-write verification): verification is false and plaintext is preserved', async () => {
    // 9a: Immediate read failure on securitySecrets/sso_oauth
    const dbReadFail = createMockDb(
      {
        'organizations/org_9a': {
          id: 'org_9a',
          securitySettings: { googleClientSecret: 'g_read_fail_secret' },
        },
      },
      { failReadOnPath: 'securitySecrets/sso_oauth' }
    );

    const r9a = await runLegacyCredentialMigration({ db: dbReadFail, dryRun: false, cleanupPlaintext: true });
    assert.equal(r9a[0].verifiedGoogleSecret, false);
    assert.equal(r9a[0].verifiedOAuthSecrets, false);
    assert.equal(r9a[0].cleanedGoogleSecret, false);
    assert.equal(r9a[0].cleanedPlaintextFields, false);
    assert.equal(dbReadFail._store.get('organizations/org_9a').securitySettings.googleClientSecret, 'g_read_fail_secret');

    // 9b: Post-write verification read failure (initial get & set succeed, verification get fails)
    const dbPostWriteFail = createMockDb(
      {
        'organizations/org_9b': {
          id: 'org_9b',
          securitySettings: { googleClientSecret: 'g_post_write_fail_secret' },
        },
      },
      { failReadOnPath: 'securitySecrets/sso_oauth', failReadAfterCount: 1 }
    );

    const r9b = await runLegacyCredentialMigration({ db: dbPostWriteFail, dryRun: false, cleanupPlaintext: true });
    assert.equal(r9b[0].migratedOAuthSecrets, true);
    assert.equal(r9b[0].verifiedGoogleSecret, false);
    assert.equal(r9b[0].verifiedOAuthSecrets, false);
    assert.equal(r9b[0].cleanedGoogleSecret, false);
    assert.equal(r9b[0].cleanedPlaintextFields, false);
    assert.equal(
      dbPostWriteFail._store.get('organizations/org_9b').securitySettings.googleClientSecret,
      'g_post_write_fail_secret'
    );
  });

  await check('10. Whole-array preservation: entry without key, null entry, malformed object, mixed valid+malformed, and empty array', async () => {
    const db = createMockDb({
      'organizations/org_missing_key': {
        id: 'org_missing_key',
        securitySettings: {
          apiKeys: [
            { id: 'k_valid_1', label: 'Valid', key: 'en_live_valid_1', role: 'Admin', status: 'active' },
            { id: 'k_no_key', label: 'No Key', role: 'Viewer', status: 'active' },
          ],
        },
      },
      'organizations/org_null_entry': {
        id: 'org_null_entry',
        securitySettings: {
          apiKeys: [
            { id: 'k_valid_2', label: 'Valid', key: 'en_live_valid_2', role: 'Admin', status: 'active' },
            null,
          ],
        },
      },
      'organizations/org_malformed_entry': {
        id: 'org_malformed_entry',
        securitySettings: {
          apiKeys: [
            { id: 'k_valid_3', label: 'Valid', key: 'en_live_valid_3', role: 'Admin', status: 'active' },
            'not-an-object',
            { label: 'Missing ID', key: 'en_live_noid', role: 'Viewer', status: 'active' },
          ],
        },
      },
      'organizations/org_empty_array': {
        id: 'org_empty_array',
        securitySettings: {
          apiKeys: [],
        },
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });

    const rMissingKey = reports.find((r) => r.organizationId === 'org_missing_key')!;
    assert.equal(rMissingKey.legacyApiKeyCount, 2);
    assert.equal(rMissingKey.verifiedApiKeys, 1);
    assert.equal(rMissingKey.cleanedApiKeys, false);
    assert.ok(rMissingKey.conflicts.includes('apiKey:k_no_key:missing_key'));
    assert.equal(db._store.get('organizations/org_missing_key').securitySettings.apiKeys.length, 2);

    const rNull = reports.find((r) => r.organizationId === 'org_null_entry')!;
    assert.equal(rNull.legacyApiKeyCount, 2);
    assert.equal(rNull.verifiedApiKeys, 1);
    assert.equal(rNull.cleanedApiKeys, false);
    assert.ok(rNull.conflicts.includes('apiKey:index_1:malformed_entry'));
    assert.equal(db._store.get('organizations/org_null_entry').securitySettings.apiKeys.length, 2);

    const rMalformed = reports.find((r) => r.organizationId === 'org_malformed_entry')!;
    assert.equal(rMalformed.legacyApiKeyCount, 3);
    assert.equal(rMalformed.verifiedApiKeys, 1);
    assert.equal(rMalformed.cleanedApiKeys, false);
    assert.ok(rMalformed.conflicts.includes('apiKey:index_1:malformed_entry'));
    assert.ok(rMalformed.conflicts.includes('apiKey:index_2:missing_id'));
    assert.equal(db._store.get('organizations/org_malformed_entry').securitySettings.apiKeys.length, 3);

    const rEmpty = reports.find((r) => r.organizationId === 'org_empty_array')!;
    assert.equal(rEmpty.legacyApiKeyCount, 0);
    assert.equal(rEmpty.cleanedApiKeys, false);
    assert.deepEqual(db._store.get('organizations/org_empty_array').securitySettings.apiKeys, []);
  });

  await check('11. Duplicate legacy API-key IDs (different roles, different labels, different keys) block migration & cleanup', async () => {
    const db = createMockDb({
      'organizations/org_dup_roles': {
        id: 'org_dup_roles',
        securitySettings: {
          apiKeys: [
            { id: 'k_dup_1', label: 'Same', key: 'en_live_same_key_1', role: 'Admin', status: 'active' },
            { id: 'k_dup_1', label: 'Same', key: 'en_live_same_key_1', role: 'Viewer', status: 'active' },
          ],
        },
      },
      'organizations/org_dup_labels': {
        id: 'org_dup_labels',
        securitySettings: {
          apiKeys: [
            { id: 'k_dup_2', label: 'Label A', key: 'en_live_same_key_2', role: 'Viewer', status: 'active' },
            { id: 'k_dup_2', label: 'Label B', key: 'en_live_same_key_2', role: 'Viewer', status: 'active' },
          ],
        },
      },
      'organizations/org_dup_keys': {
        id: 'org_dup_keys',
        securitySettings: {
          apiKeys: [
            { id: 'k_dup_3', label: 'Key A', key: 'en_live_key_a', role: 'Admin', status: 'active' },
            { id: 'k_dup_3', label: 'Key B', key: 'en_live_key_b', role: 'Admin', status: 'active' },
          ],
        },
      },
    });

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });

    for (const [orgId, dupId] of [
      ['org_dup_roles', 'k_dup_1'],
      ['org_dup_labels', 'k_dup_2'],
      ['org_dup_keys', 'k_dup_3'],
    ]) {
      const r = reports.find((item) => item.organizationId === orgId)!;
      assert.ok(r.conflicts.includes(`apiKey:${dupId}:duplicate_id`), `Expected duplicate_id conflict for ${orgId}`);
      assert.equal(r.verifiedApiKeys, 0, `Duplicate entries must not count as verified for ${orgId}`);
      assert.equal(r.cleanedApiKeys, false, `Whole-array cleanup must be blocked for ${orgId}`);
      assert.equal(db._store.get(`organizations/${orgId}/apiKeys/${dupId}`), undefined, `Must not migrate ${dupId}`);
      assert.equal(db._store.get(`organizations/${orgId}`).securitySettings.apiKeys.length, 2, `Must preserve array for ${orgId}`);
    }
  });

  await check('12. Concurrent source-array modification during migration blocks cleanup and preserves updated array', async () => {
    let mutatedOnce = false;
    const db = createMockDb(
      {
        'organizations/org_concurrent': {
          id: 'org_concurrent',
          securitySettings: {
            apiKeys: [
              { id: 'k_conc_1', label: 'Initial Key', key: 'en_live_conc_1', role: 'Admin', status: 'active' },
            ],
          },
        },
      },
      {
        onBeforeTransaction: (store) => {
          if (mutatedOnce) return;
          mutatedOnce = true;
          const doc = store.get('organizations/org_concurrent');
          doc.securitySettings.apiKeys.push({
            id: 'k_conc_2',
            label: 'Concurrent Key',
            key: 'en_live_conc_2',
            role: 'Viewer',
            status: 'active',
          });
          store.set('organizations/org_concurrent', doc);
        },
      }
    );

    const reports = await runLegacyCredentialMigration({ db, dryRun: false, cleanupPlaintext: true });
    const r = reports[0];
    assert.equal(r.verifiedApiKeys, 1);
    assert.equal(r.cleanedApiKeys, false);
    assert.ok(r.conflicts.includes('apiKeys:concurrent_modification'));
    const preservedKeys = db._store.get('organizations/org_concurrent').securitySettings.apiKeys;
    assert.equal(preservedKeys.length, 2, 'Updated source array must remain intact');
    assert.equal(preservedKeys[1].id, 'k_conc_2');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
