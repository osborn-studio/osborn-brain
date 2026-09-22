# Frozen PA bridge contract

The schema is copied byte for byte from PA S1 commit
`182e384e61e527ee31750bebcc30cf85676b7ef2`,
`docs/handoffs/pa-brain-s1/golden/contracts.schema.json`.
Its JCS SHA256 is
`0332392777529977ded8d4bb7aa7726b1709cd3215f7c5a59933349b89109a35`.
Brain verifies this value at module load and does not redefine source identities.

`src/pa-bridge/contracts.ts` ports PA's `pa-jcs/1.0`, strict token parser,
Ajv validation, purpose authorization and bounded directory verification from
`apps/web/app/api/lib/bridge/{json,contracts,pack,files}.js` at that commit.
There is no runtime dependency on a PA checkout, database, API or model.
The schema and original S1 fixtures must not be formatted or line-ending normalized.

The importer additionally requires sorted manifest paths, exact media types,
matching source scope, a finite authorization time, and PA's 1 MiB persisted
source limit. It loops bounded file reads to handle short reads, checks file
device/inode identity and rejects sparse in-memory JSON arrays. These checks do
not change the frozen schema or golden digests.

`tests/fixtures/pa-bridge/s1` contains only S1's authored, non-private engineering
examples. The `persisted-sample` records the real isolated PostgreSQL test export;
it is not a real personal article or historical capture. Fixture grants are
explicitly selected by the tests, valid until 2027-09-22 08:00 UTC and permit only
local Brain processing. External processing remains denied. Shipping a fixture
configuration never grants permission to process a user's actual materials.

The package digest proves integrity, not transport or user identity. An operator
must select a controlled directory and an independent trusted configuration.
The directory must not be concurrently replaced by an attacker during validation.
No archive extraction or network transfer is implemented here. Consumers must
recheck current rights and retained control events before display, acceptance,
export or any external processing; a successful import is not a perpetual grant.
