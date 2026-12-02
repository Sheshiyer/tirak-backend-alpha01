# Project handoff

## Core onboarding rollout candidate · 2 December 2026

Branches from the retained production Worker source `56624b9`. Migration
`031_core_guide_lifecycle_email.sql` adds durable Pending and Verified email
events. The Worker uses the existing notification queue and retained schedule.
Complete newly reviewed listings become public after account activation and
profile verification. The existing public identity and trial checks also apply
to legacy search suggestions. Guide detail includes the older iOS experience
shape with the same service IDs.

TypeScript, 805 tests with outbound provider calls blocked, and the disposable
Worker journey are the release evidence. The targeted SQLite test checks the
review-to-publication gates and one accepted provider call per milestone.
Recheck the current Worker and exact D1 ledger before applying only migration
`031`. Use the approved retained Worker release path and read back the private
test mailbox and the same listing IDs on Android and iOS after release.

## Checkpoint

- Status: `draft-held`
- Portfolio: `thoughtseed`
- Repository: `tirak-backend-alpha01`
- Registry WorkObject: `branch:tirak`
- GitHub: `Sheshiyer/tirak-backend-alpha01`

This packet was drafted by the packet-authoring tool from registry and
repository evidence. It has not been reviewed by a human and is not
committed.

## Completed

- Registry WorkObject matched via `sourceInventory`.
- Packet drafted: all six files present.
- No fields were flagged for review.

## Next action

Review this draft packet, resolve any items flagged in the review summary,
commit the six files as a single repository change, and move
`packet_status` to `reviewed-held`. A relocation manifest approval and a
live-apply approval both remain separate, later steps.

## Verification

```bash
npm install
npm run test
git status --short
```

No registry, capsule, relocation, session, Paseo, provider, or deployment
mutation has been performed by drafting this packet.

## Source release candidate — 2026-09-19

Publication follow-up: source commit `0971aba` is pushed on
`codex/release-court-feedback` with draft PR #29; GitHub CI passes. No live
deployment or migration occurred. Production/preview Expo currently target the
default Worker, whose `/health` reports `environment: development`. Cloudflare
sign-in and exact data-target reconciliation are still required.

- Prepared `codex/release-court-feedback` from remote main
  `977ff8c5a0cfadda6b20da3844b0fbdef45a60e0`, preserving existing history.
- Current backend application/config/test changes are integrated, including
  existing payment application source without activating payments.
- Release scope, verification and migration safeguards are recorded in
  `docs/execution/release-court-feedback-20260919.md`.
- Typecheck, all 407 tests across 34 files, and the portable local account-trust
  integration probe pass.
- No commit, push, deployment, remote migration, credential or provider-policy
  change was performed. Select the actual Worker/D1 target before any release;
  do not use blanket migration/deploy wrappers.

## Authorized backend promotion — 2026-09-19

The app's current default `tirak-backend` Worker and `tirak-development` D1
were selected to preserve its existing users. A restricted backup was exported
and restored successfully before applying only `015_account_trust.sql` to that
D1. The schema, migration ledger, unchanged user/booking counts, and zero
foreign-key violations were read back. Source commit `c7d10eb` removed the
checked-in JWT placeholder and added a release-gate check; 407 tests, the local
account-trust probe, and GitHub CI passed.

Worker version `6dcb5ac9-3501-4e9d-816c-e77d43c0ddac` is deployed at 100%
to the app's existing URL. Its JWT binding is `secret_text`; the old signing
key is rejected. The three payment controls are disabled. Health/public smoke
checks and protected-route denial checks passed. The private backup receipt is
held outside Git. No payment/provider activation, production OTA, or device
test occurred. See `docs/execution/release-court-feedback-20260919.md` for
exact boundaries and remaining acceptance gates.

## Tirak Admin access — 2026-09-20

The owner's Tirak application account was provisioned with the existing
`admin` role in `tirak-development` after a restricted D1 backup and restore
check. The app has no distinct `superadmin` role. Account identifiers and the
credential are held outside Git.

The deployed default Worker initially omitted `https://admin.tirak.app` from
`FRONTEND_URLS`, so browser login failed at CORS preflight before reaching
authentication. Wrangler profile `tirak` deployed the origin addition as
Worker version `c1617173-57e7-4313-9295-3491f6bf8d66`. Version readback
confirmed the same D1 binding, `JWT_SECRET` secret binding, and all three
payment controls disabled. The owner account then signed in through the
in-app browser; the dashboard's 29-user count matched D1. Device verification
and any production release decision remain separate.

## Retained Core release preparation — 2026-11-07

Preparation preserves current main's deliberate release-workflow removal.
`release:prepare:core` validates the retained default service against a private
complete resource contract and creates only a local production-configured
dry-run artifact. Named staging/production deployment contracts are unchanged.
The exact-module replay command uses disposable resources and synthetic secrets.
Private provider snapshots, rollback bytes and receipts stay outside Git.

The existing provider cron remains an explicit held disposition: preserve the
trigger while the scheduled handler stays disabled and skips D1. A later owner
decision and trigger-preserving promotion procedure are required. No migration
execution is needed for the already-applied Core prerequisites.

Canonical Core application intake rejects explicit Plus mode before persistence.
The separate shared legacy vendor-application Plus behavior is retained and
covered with disposable SQLite. Legacy Core retirement still depends on the
published website redirect and caller inventory. See
`docs/execution/retained-core-release-preparation.md` for commands and gates.

## Invited Core guide sign-in · 1 December 2026

The pinned Core Worker returned HTTP 500 for an approved guide whose invitation was still awaiting password setup. The local auth guard returns the standard invalid-credentials HTTP 401 until a password exists. The connected disposable lifecycle preserved one-time activation and first sign-in. The focused auth and communications recovery suite passed 20 tests, and typecheck and diff checks passed. Hosted rollout and acceptance remain open in the private lifecycle tracking issue.
