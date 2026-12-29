# @schwartz/contracts

Schemas for every object on the wire (SPEC §6), and the functions both sides must agree on. Each schema decodes to exactly what it reads: timestamps, digests and keys stay strings, so a decoded object can be signed, verified and digested as is. A schema and its type share a name.

## Entry points

| Import | Holds | May be used by |
|---|---|---|
| `@schwartz/contracts` | Everything below | Everyone |
| `@schwartz/contracts/console` | `ConsoleApi` and what it carries. Reaches no `node:` module, so a browser can load it. | The console and the coordinator |
| `@schwartz/contracts/job-file` | `JobFile`, `JobItem`, `ScorerConfig`: expected answers | Services, scorers and the owner CLI. Never worker code (SPEC §3.5). |
| `@schwartz/contracts/fixtures` | `FAKE_RUNTIME`, `FAKE_WORKER_BUILD`, `fakeModelSpec`, `fakeJobFile`, `fakeCompletion` | The fake runtime and tests |

`fakeCompletion(requestBytes)` is the fake runtime's whole answer. It gets one item of `fakeJobFile` right and one wrong, so a correct grade run gives two 1s and two 0s.

## Exports

- **Tickets and receipts:** `Ticket`, `Receipt`, `ReleaseRef`, `RuntimeRef`, `IntakeCheck`, `INTAKE_CHECKS` (in order)
- **Results:** `ResultHeader`, `Execution`, `Envelope`, `encodeResult`, `readResult`, `decodeResult`, `resultBytesLimit`, `ANY_TICKET`, types `ResultBody`, `DecodedResult` and `ResultBounds`
- **Enrollment:** `HardwareProfile`, `sortedGpus`, `EnrollmentRequest`, `EnrollmentStatus`, `EnrollmentRecord`, `Advertisement`, `hardwareIdOf`, `fingerprintWordsOf`, `enrollArguments`
- **Models and inputs:** `ModelSpec`, `WeightsSources`, `SourcedModel` (a spec with its download sources beside it), `InputBlob`, `buildRequest`
- **Log:** `LogEntry`, `nextLogEntry`, `logEntryHash`, `verifyLogChain`, `GENESIS_HASH`, type `LogEvent`
- **Usage:** `UsageRecord`, `UsageQuantity`, `UsageCounts`, `Purpose`, `ServiceClass`
- **API:** `SchwartzApi` (group `worker`), `EnrollmentStatusRequest`, `ModelsRequest`, `AvailableModels`, `PollRequest`, `HeartbeatRequest`, `ReleaseRequest`, `UploadRequest`, `FinalizeRequest`, `Assignment`, `MAX_CLOCK_SKEW_MS`; errors `RequestRefused` (403), `TicketNotLive` (409) and `RateLimited` (429)
- **Keys:** `generateKeyPair`, `importPrivateKey`, `exportPrivateKey`, `keyIdOf`, `workerIdOf`, `signObject`, `verifyObject`, type `KeyPair`
- **Bytes:** `canonicalJson`, `canonicalBytes`, `digestOf`, `digestBytes`, `decodeStrict`, `decodeCanonical`, `DecodeError`
- **Privacy:** `privacyProblems`, and its parts `headerPrivacyProblems` and `executionPrivacyProblems`
- **Primitives:** `LIMITS`, `Digest`, `KeyId`, `Uuid`, `WorkerId`, `Timestamp`, `Label(max)`, `Text(max)` and the rest of `src/primitives.ts`

## Pairing (SPEC §4.3)

The console shows one command that ends in `enrollArguments(...)`. The worker posts a signed `EnrollmentRequest` to `enroll` once: a second request with the same token voids the enrollment. Then it asks `enrollment` until the status is `enrolled` or `refused`. If the answer to `enroll` is lost, it asks `enrollment`; `unknown-key` there means that the request never arrived. The worker prints `fingerprintWordsOf(machineKeyId)` from its own key, never the words from the response.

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

const bounds = { executions: ticket.inputs.length * ticket.samples, maxTokens: ticket.maxTokens }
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
