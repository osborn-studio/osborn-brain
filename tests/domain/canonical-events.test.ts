import { describe, expect, it } from "bun:test";
import {
  CanonicalEventProjectionError,
  projectCanonicalRegistry,
} from "../../src/domain/canonical-events.ts";
import { validateLedgerEvent } from "../../src/domain/event-ledger.ts";
import canonicalCreatedFixture from "../fixtures/events/canonical-created.json";
import canonicalDeletedFixture from "../fixtures/events/canonical-deleted.json";

const created = validateLedgerEvent(canonicalCreatedFixture);
const deleted = validateLedgerEvent(canonicalDeletedFixture);

describe("canonical event projection", () => {
  it("replays the accepted ledger fixtures into a tombstone", () => {
    const registry = projectCanonicalRegistry([created, deleted]);

    expect(registry.objects[0]).toMatchObject({
      canonicalId: created.aggregate_id,
      lifecycle: "tombstone",
      currentPath: null,
      currentSlug: null,
    });
    expect(registry.aliases).toHaveLength(2);
  });

  it("fails closed when a full replay does not begin at offset one in order", () => {
    expect(() => projectCanonicalRegistry([deleted])).toThrow(CanonicalEventProjectionError);
    expect(() => projectCanonicalRegistry([created, { ...deleted, offset: 3 }])).toThrow(
      "Expected canonical projection event offset 2, received 3",
    );
  });
});
