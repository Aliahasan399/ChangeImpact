# Fixture Repo F — GitHub webhook ground truth

Recorded/synthetic `pull_request` webhook payloads for the Phase 7
GitHub integration (ADR-034). No real repositories, secrets, or
personal data: repository `owner/repo` (id 111), PR 12, installation
77, base/head SHAs are dummy hex strings.

## Layout

- `webhooks/*.json` — raw delivery bodies (sign exactly these bytes in
  tests; `malformed.json` is intentionally invalid JSON).
- `expected-outcomes.json` — the independent acceptance policy per
  case, derived from ADR-034 (not from the implementation):
  `signature` selects how the test signs (`valid` = HMAC with the test
  secret, `invalid` = wrong MAC, `missing` = omit header);
  `deliveryId: null` omits the delivery header; `repeat: 2` delivers
  twice and expects the second to deduplicate; `expect` pins the HTTP
  status and, for accepted deliveries, the durable inbox state
  (`queued` / `held`), and for ignored events that no record exists.

## Cases

| Case | Policy |
| --- | --- |
| `opened-standard`, `reopened`, `synchronize-new-head`, `ready-for-review` | accepted → `queued` |
| `opened-draft`, `synchronize-draft` | accepted → `held` (no analysis until ready) |
| `closed-ignored`, `converted-to-draft-ignored`, `edited-unsupported`, `push-event-ignored` | verified then `202 {ignored:true}`, no inbox record |
| `malformed-signed` | valid signature over malformed JSON → `400`, no record |
| `missing-installation` | accepted → `queued` (processing later finishes unsupported) |
| `fork-deleted-head` | accepted → `queued` (head repo null; processing outcome is mirror-dependent) |
| `duplicate-delivery` | second delivery `deduplicated:true`, one record |
| `invalid-signature`, `missing-signature` | `401`, no record |
| `missing-delivery-header` | `400`, no record |

Full end-to-end PR scenarios (real mirror analysis, Check Run,
comment publication, new-head updates, missing-commit waiting) live
in `apps/api/test/github-pr-analysis.test.ts`; this corpus pins the
acceptance layer independently of processing.
