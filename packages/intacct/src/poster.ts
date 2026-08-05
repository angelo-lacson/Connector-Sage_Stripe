/**
 * Adapter: an `IntacctClient` seen as core's `JournalPoster`.
 *
 * The two interfaces were structurally compatible but differently named —
 * `post` versus `postJournalEntry` — which left the orchestrator unable to
 * accept a real client without a hand-written wrapper at every call site. This
 * is that wrapper, written once.
 *
 * The dry-run contract survives the adaptation, and that matters: a client with
 * `dryRun: true` returns `posted: false`, which `runArBatch` treats as "release
 * the claims and leave the ledger untouched". So the whole pipeline can be run
 * against real data, producing real payloads, with no durable side effect.
 */

import type { JournalLine, JournalPoster, PostResult } from '@stripe-sage/core';

import type { IntacctClient } from './client.js';

export function asJournalPoster(client: IntacctClient): JournalPoster {
  return {
    async post(lines: readonly JournalLine[]): Promise<PostResult> {
      const result = await client.postJournalEntry(lines);
      return result.posted
        ? { posted: true, intacctRef: result.intacctRef }
        : { posted: false };
    },
  };
}
