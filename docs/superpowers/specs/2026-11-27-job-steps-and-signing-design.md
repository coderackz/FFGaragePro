# Job card steps, QC and the client's signing link — design (Stages 2 and 3)

**Date:** 2026-11-27 · **Status:** the user asked to "complete all stages and verify" — they handed over the how, so every call
below is the builder's *(my call)* unless quoted. Builds on Stage 1 (docs/superpowers/specs/2026-11-27-job-estimates-design.md).

## The user's flow (Stage 1 spec)
Advisor makes the job card → accountant makes the estimate and sends it → client approves (**signing a link** or a phone
call) → accountant orders parts → parts delivered → job done → **QC** → invoice.

## Stage 2 — job card steps, QC, stock from Approved

### Steps
`Open → Approved → In progress → QC → Completed → (Invoiced)`; the old status menu on job cards is replaced by step buttons.

| From | Button | To | Rule |
|---|---|---|---|
| Open | **Record approval** (job card with no estimate: walk-in agreed at the counter) | Approved | who, how, when, note — the same record as an estimate's |
| Open | (its estimate is approved) | Approved | automatic, with the write-back of Stage 1 |
| Approved | **Start work** | In progress | |
| In progress | **Ready for QC** | QC | |
| QC | **QC passed** (note optional) | Completed | records who and when |
| QC | **QC failed** (note required) | In progress | records who, when and why |
| Completed | **Reopen** | In progress | the last QC result is cleared |

- A job card with an estimate is approved only through its estimate ("Record the approval on EST-00012") *(my call: one record)*.
- Approved can't go back to Open: the approval is a fact *(my call)*.
- Anyone who edits documents moves the steps and does QC *(my call: small garages; mechanics aren't users)*.
- **Convert to invoice** stays possible from any step; before Completed it asks "JC-00031 hasn't passed QC. Invoice anyway?"
  (like the order warning) *(my call: never block billing)*.
- A job card converted from an **approved** estimate starts at Approved; from an unapproved one (old way), at Open.

### Stock from Approved
- An **Open** job card takes no shelf stock; from Approved on, its lines take stock as today (and the invoice still takes
  what the job card didn't). This lives in `reconcileDocumentStock`, so sync and the cloud follow it with no extra rule.
- Approval never fails for stock: the shelf may go below zero, as sync allows *(my call: the client's yes is a fact; the
  "block" setting still applies to edits after it)*. Creating an Open job card no longer checks stock.
- **Migration 32** moves existing Open job cards to **Approved**: they already took their stock, and leaving them Open
  would put it back on the next save *(my call)*.
- Limits: extra lines added to a job card already in progress take stock at once, before a re-estimate is approved; the
  reorder report doesn't count what Open job cards will need.

### Data (migration 32)
`documents.qc_result` ('passed' | 'failed'), `qc_by` (user), `qc_at`, `qc_note`; each step is also in the audit log.
A job card's own approval uses Stage 1's approval columns. All synced (columns on `documents`).

## Stage 3 — the client signs a link

### Flow
1. On a draft or sent estimate: **Signing link** → the app makes a link and shows it with **Copy**, **WhatsApp** and
   **Email** (the "Estimate ready" text with the link added). Making it marks a draft estimate Sent.
2. The client opens `https://garagepro.fleetfix.ae/sign/<garage code>/<token>` on any phone: the garage's name, the
   estimate (number, date, vehicle, lines with a tick each, totals, notes), **Your name**, a **signature box**, a tick
   "I approve the work ticked above", and **Approve**.
3. Approving records the approval as **Signed online** — name, time, the lines left unticked as declined, the signature —
   and does everything Record approval does (job card lines, job card Approved, stock). The garage sees it on its next sync.
4. The page then shows "Approved — thank you"; opening the link again shows the same, read-only.

### Rules and checks *(my calls)*
- Only on the cloud: a PC not linked to Fleetfix Cloud doesn't show the button ("Connect to Fleetfix Cloud to send
  signing links"). A link made on a PC works once that PC has synced (the dialog says so).
- The token is 32 random bytes (base64url); only its SHA-256 is stored and synced, so a copy of the data can't open
  links. It is shown once; a lost link is replaced with **New link** (the old one stops working).
- A link stops working when: it is 14 days old; a newer link is made; it's voided (**Void link**); the estimate is
  re-estimated, approved another way, or converted. The page says which ("This estimate has changed — ask the garage for
  a new link" / "This link has expired").
- The page shows only what the printed estimate shows: no costs, vendors or internal data.
- The cloud limits `/api/sign/*` to 30 requests per 10 minutes per address. The signature is a PNG up to 200 KB; the
  name 1–120 characters; at least one line must stay ticked.
- A garage whose subscription has ended (read-only) can't take signatures.

### Data (migration 32)
`estimate_links` (id, document_id, revision, token_hash unique, expires_at, created_by, created_at, voided_at,
signed_at, signed_name, signature_png, signed_ip, signed_agent). Synced (updates allowed). `APPROVAL_WAYS` gains `link`
("Signed online"); the approval card and the printed estimate show the signature.

## Approaches considered
- **Stage 2 — A. Steps as job card statuses (picked):** one status field; lists, filters and sync already handle it.
  **B. A separate workflow table:** more flexible history, but every list and report would need a join; the audit log
  already keeps history.
- **Stage 3 — A. A small public page in the cloud with a token per link (picked).** **B. A PDF the client signs and
  sends back:** no new server work, but the accountant has to read it and record approval by hand, which already exists
  (Signed copy). **C. A one-time code by SMS:** needs an SMS provider the garages don't have.

## Non-goals
Mechanic assignment and time per step; QC checklists; an e-mail to the garage when a link is signed; signing on a PC
that isn't linked; undoing an approval.

## Anti-goals
A signature page that shows costs or another estimate; a link that still works after the estimate changed; a job card's
parts leaving the shelf before the client agreed (walk-ins: before the advisor records it); billing blocked by a step.
