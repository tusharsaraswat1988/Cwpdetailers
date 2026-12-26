# CWP staff attendance — field check-in and office check-out

## Scope
- **Two attendance punches daily:** morning field check-in and evening office check-out.
- Morning staff check-in records GPS and existing selfie evidence as applicable, without an office-distance rejection.
- Self check-out validates current GPS accuracy (200m maximum) and the assigned branch office radius (150m default).
- Existing attendance row, staff API, location logs and admin override are reused. DCC operations and service execution stay independent.
- A repeated identical check-out is idempotent; staff cannot change an existing check-out time.
- In the staff GPS history, field check-in is labelled `GPS recorded`, not `Outside zone`.

## Important rollout dependency
Apply migration `091_branch_office_checkout_geofence.sql` and configure the *real* office latitude/longitude in **Admin > Branches > Edit Branch** for every active branch **before enabling check-out**. Missing coordinates cause the explicit `OFFICE_LOCATION_NOT_CONFIGURED` response; coordinates are deliberately not guessed. Administrators retain their existing attendance correction process.

## Verification
- Unit tests: `officeCheckout.test.ts` (at office / away).
- API regression: `staff-attendance-punchout.test.ts` (check-in, office checkout, missing config, out-of-zone, duplicate, existing security checks).
- GitHub PR CI: API tests, client tests, API build, PWA build.
- Manual checks required on Android: GPS accuracy retry and mobile screen presentation.

## Not in scope
No operational punches, job-by-job time calculation, DCC productivity attribution, salary changes, continuous GPS tracking or new workforce activity tables.

## Known source discrepancy
The screenshots show a **Priority Action Inbox** and **Staff & Workforce** attendance card. Those exact modules/strings are not present in the examined `main` branch. This patch corrects the available staff attendance API, staff dashboard, branch configuration and attendance GPS-history labels. Any separate runtime Command Centre signal code must be reconciled against the deployed revision before claiming those two screens are fully fixed.
