/** Hermetic coverage for the hub-only attention command. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mainAsync } from '../src/cli.ts';
import { hubBindingPath, writeHubBinding } from '../src/hub.ts';
import type { Credential } from '../src/hub.ts';
import { kcHuman, makeIo, routedFetch } from './hubkit.ts';

const ORIGIN = 'http://127.0.0.1:9';
const OAUTH_CRED: Credential = {
  kind: 'oauth',
  accessToken: 'mcpat_attention_fixture',
  refreshToken: 'rt_attention_fixture',
  expiresAt: Date.now() + 3_600_000,
  clientId: 'client_attention_fixture',
};

function bind(t: ReturnType<typeof makeIo>): void {
  t.store.set(kcHuman(ORIGIN), JSON.stringify(OAUTH_CRED));
  writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
}

test('attention --hub queries GET /api/attention with the human credential and prints the hub body unchanged', async () => {
  const body = {
    items: [
      {
        kind: 'question',
        workflow: 'wf_1',
        step: 'merge-gate',
        message: 'base drift hold',
      },
    ],
  };
  const { fetch, calls } = routedFetch({
    'GET /api/attention': () => ({ status: 200, json: body }),
  });
  const t = makeIo({ fetch });
  bind(t);

  const code = await mainAsync(['attention', '--hub', ORIGIN], t.io);

  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${ORIGIN}/api/attention`);
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.authorization, `Bearer ${OAUTH_CRED.accessToken}`);
  assert.equal(t.out.join('\n'), JSON.stringify(body, null, 2));
});

test('attention without --hub fails before local state or network access', async () => {
  let networkCalls = 0;
  const fetch = (() => {
    networkCalls += 1;
    throw new Error('network must not be reached');
  }) as unknown as typeof globalThis.fetch;
  const t = makeIo({ fetch });

  const code = await mainAsync(['attention'], t.io);

  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /no local-engine equivalent/u);
  assert.match(t.err.join('\n'), /--hub <url>/u);
  assert.equal(networkCalls, 0);
  assert.equal(existsSync(join(t.cwd, '.owenloop', 'state.db')), false);
});

test('attention rejects a valueless --hub and extra positional arguments before credentials or network access', async () => {
  let networkCalls = 0;
  const fetch = (() => {
    networkCalls += 1;
    throw new Error('network must not be reached');
  }) as unknown as typeof globalThis.fetch;
  const t = makeIo({ fetch });

  assert.equal(await mainAsync(['attention', '--hub'], t.io), 1);
  assert.match(t.err.join('\n'), /missing value for --hub/u);
  assert.equal(await mainAsync(['attention', 'unexpected', '--hub', ORIGIN], t.io), 1);
  assert.match(t.err.join('\n'), /invalid attention arguments/u);
  assert.equal(networkCalls, 0);
});

test('attention surfaces a hub message and rejects malformed JSON responses', async () => {
  {
    const { fetch } = routedFetch({
      'GET /api/attention': () => ({ status: 403, json: { message: 'not allowed to view attention' } }),
    });
    const t = makeIo({ fetch });
    bind(t);
    assert.equal(await mainAsync(['attention', '--hub', ORIGIN], t.io), 1);
    assert.match(t.err.join('\n'), /not allowed to view attention/u);
  }

  {
    const { fetch } = routedFetch({
      'GET /api/attention': () => ({ status: 200, raw: '{invalid json' }),
    });
    const t = makeIo({ fetch });
    bind(t);
    assert.equal(await mainAsync(['attention', '--hub', ORIGIN], t.io), 1);
    assert.match(t.err.join('\n'), /attention: malformed success response/u);
  }
});
