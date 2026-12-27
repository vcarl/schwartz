# @schwartz/contracts

Schemas for every object on the wire (SPEC §6), and the functions both sides must agree on. Each schema decodes to exactly what it reads: timestamps, digests and keys stay strings, so a decoded object can be signed, verified and digested as is. A schema and its type share a name.

## Entry points

| Import | Holds | May be used by |
|---|---|---|
| `@schwartz/contracts` | Everything below | Everyone |
| `@schwartz/contracts/job-file` | `JobFile`, `JobItem`, `ScorerConfig`: expected answers | Services, scorers and the owner CLI. Never worker code (SPEC §3.5). |
| `@schwartz/contracts/fixtures` | `FAKE_RUNTIME`, `FAKE_WORKER_BUILD`, `fakeModelSpec`, `fakeJobFile`, `fakeCompletion` | The fake runtime and tests |

`fakeCompletion(requestBytes)` is the fake runtime's whole answer. It gets one item of `fakeJobFile` right and one wrong, so a correct grade run gives two 1s and two 0s.

## Exports

- **Tickets and receipts:** `Ticket`, `Receipt`, `ReleaseRef`, `RuntimeRef`, `IntakeCheck`, `INTAKE_CHECKS` (in order)
- **Results:** `ResultHeader`, `Execution`, `Envelope`, `encodeResult`, `readResult`, `decodeResult`, `resultBytesLimit`, `ANY_TICKET`, types `ResultBody`, `DecodedResult` and `ResultBounds`
- **Enrollment:** `HardwareProfile`, `EnrollmentRequest`, `EnrollmentRecord`, `Advertisement`, `hardwareIdOf`
- **Models and inputs:** `ModelSpec`, `InputBlob`, `buildRequest`
- **Log:** `LogEntry`, `nextLogEntry`, `logEntryHash`, `verifyLogChain`, `GENESIS_HASH`, type `LogEvent`
- **Usage:** `UsageRecord`, `UsageQuantity`, `UsageCounts`, `Purpose`, `ServiceClass`
- **API:** `SchwartzApi` (group `worker`), `PollRequest`, `HeartbeatRequest`, `ReleaseRequest`, `UploadRequest`, `FinalizeRequest`, `Assignment`, `MAX_CLOCK_SKEW_MS`; errors `RequestRefused` (403) and `TicketNotLive` (409)
- **Keys:** `generateKeyPair`, `importPrivateKey`, `exportPrivateKey`, `keyIdOf`, `workerIdOf`, `signObject`, `verifyObject`, type `KeyPair`
- **Bytes:** `canonicalJson`, `canonicalBytes`, `digestOf`, `digestBytes`, `decodeStrict`, `decodeCanonical`, `DecodeError`
- **Privacy:** `privacyProblems`, and its parts `headerPrivacyProblems` and `executionPrivacyProblems`
- **Primitives:** `LIMITS`, `Digest`, `KeyId`, `Uuid`, `WorkerId`, `Timestamp`, `Label(max)`, `Text(max)` and the rest of `src/primitives.ts`

## Sign, verify, digest

```ts
const pair = generateKeyPair() // { publicKey, keyId, privateKey }
const envelope = signObject(pair, { kind: "result", ticketDigest, /* ... */ })

// Decode first (it refuses unknown fields), then verify with a key you already trust.
const ticket = yield* decodeStrict(Ticket)(input)
verifyObject(coordinatorPublicKey, ticket) // boolean, never throws

digestOf(ticket) // the ticket digest: canonical bytes, signature included
digestBytes(bytes) // SHA-256 of raw bytes
```

`signObject` signs every field it is given and appends `signature`. `verifyObject` checks the signature only: compare `node`, key ids and times yourself. A signed worker request contains other signed objects (`advertisement`, `envelope`); verify each one.

## Encode and decode a result

```ts
const { bytes, digest } = encodeResult({ header, executions })

const bounds = { executions: ticket.inputs.length * ticket.samples, maxTokens: modelSpec.maxTokens }
const result = yield* decodeResult(bytes, bounds) // fails with DecodeError
result.digest // the resultDigest
result.executionDigests[i] // replay index and grade key for result.executions[i]
```

`decodeResult` holds every execution. For a body of any size, use `readResult(bytes, bounds, each)`: it hands each `{ execution, digest, index }` to `each` and keeps none of them. What `each` learns counts only once `readResult` succeeds. Pass `ANY_TICKET` when the ticket is not at hand.

Without `bounds`, `decodeResult` allows whatever any ticket could. `resultBytesLimit(bounds)` is the largest body the coordinator takes for a ticket.

`encodeResult` does not validate. A worker runs `decodeResult` on its own bytes, and `privacyProblems(result, [hostname, userName, homeDirectory])`, before it uploads them. Intake runs both, without the names.

`decodeCanonical(InputBlob, LIMITS.blobBytes)(bytes)` does the same for a content-addressed JSON object. Check `digestBytes(bytes)` against the digest you asked for first.

## Serving the API

`SchwartzApi` refuses unknown fields on both sides. The body limit is the server's and the client's job: provide `HttpIncomingMessage.MaxBodySize` with `ByteSize.bytes(LIMITS.bodyBytes)`. `test/api.test.ts` shows it.
