# Moving credit between customers needs Accounts or Admin — design

Date: 2026-12-27. Follows docs/superpowers/specs/2026-12-26-cancel-refund-reissue-design.md (released to the cloud 2026-12-26, schema 38).

## Why
When a paid invoice is cancelled and re-issued, its corrected draft can be put on a different customer. Issuing it moves the paid money (held credit) from the old customer to the new one. Today anyone who can edit and issue invoices can do that, Service Advisors included. That's a money decision: the owner wants it limited to Accounts and Admin, with others able to ask for it.

## Goals
- Only someone with a new right, **"Move credit between customers"**, can issue a corrected invoice that moves credit.
- Anyone else who can issue invoices can still do it if someone with the right approves it on the spot, the same way as the credit-limit approval.
- Each move records who approved it.

## Non-goals
- No waiting-request queue or alerts (approach B, not chosen).
- No change to *changing* the customer on a corrected draft. That moves nothing; only issuing moves credit.
- No change to refunds, keeping credit, or plain re-issue to the same customer.

## Anti-goals
- An advisor quietly moving a customer's money with no approver on record.
- A PC that hasn't updated letting someone move credit without the check. The schema bump below makes such PCs stop syncing until they update.

## Approaches considered
- **A. Approve on the spot (chosen by the user).** The issue window asks for an approver's username and password, using the existing approval box (`useOwnerApproval`, `approvalBy`), the same one the credit-limit approval uses. Works offline; small.
- B. A request that waits on an Accounts list. Not chosen: needs a new list, alerts and sync; bigger than the need.

## Design
- **New right** `credit.move`, labelled "Move credit between customers", needing the Invoices area. Added to `RIGHTS` in packages/shared/src/roles.ts.
- **Starter roles:** Admin / Accountant and Admin get it. The Owner has every right already. Other roles don't, and the owner can tick it for any role in Users & roles.
- **Migration 39:** adds `credit.move` to the existing `accountant` and `admin` built-in roles in every garage. Roles the owner has customised keep their ticks; the right is added only to those two built-in ids. The cloud deploys before PCs, as with 38.
- **At issue** (routes/documents.ts, where `moveFrom`/`moving` is worked out): if `moving > 0` and the user lacks `credit.move`, the issue is refused with code `credit_move_approval` and the message "Moving AED x of credit from <A> to <B> needs someone allowed to move credit". The window opens the approval box. The approver must have `credit.move`. A right password from someone without it gets "<name> isn't allowed to approve this".
- **Both approvals at once:** if the same issue also goes over the credit limit, one approval covers both only when the approver has both rights. Otherwise the refusal says which right is missing. (Builder's call.)
- **Where it shows:** the issue window already says "AED x of credit will move from A to B". For a user without the right it adds "Needs approval from Accounts or Admin".
- **Audit:** the existing `credit.transfer` audit entry gains `approvedBy` (the approver's name) when one was needed.
- **Sync:** the cloud doesn't re-check rights on incoming transfers. That's how the credit-limit approval works, and the PC already checked.

## Left to the builder
- Exact wording beyond the lines above.
- Tests: server (refused without the right; passes with an approver who has it; refused for an approver who lacks it; both approvals together); migration (built-in roles get the right, custom roles untouched); e2e step in e2e:refund (an advisor issues a moved corrected invoice through the approval box).

## Timing
Garages haven't installed the schema-38 PC update yet (the Windows installer was still building). Shipping this before they do means they only update once. Order: cloud first (schema 39), then the PC installer.
