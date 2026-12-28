# Security Policy

## Project status

Vetted is an early release (v0.1). It has not been independently security-reviewed. Do not run untrusted code with it in production unless you accept the risks described in the [README](README.md#security--residual-risk-disclosure).

## Supported versions

Only the latest release and the `main` branch receive security fixes.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately using GitHub's [private vulnerability reporting](https://github.com/fitsum-MGM/Vetted/security/advisories/new) (the "Security" tab, then "Report a vulnerability").

Please include:

- what the problem is and where it is (file, endpoint or component)
- steps to reproduce it
- the impact you expect
- the version or commit you tested

I will try to confirm your report within a week and keep you updated on the fix. This is a personal open-source project, so these times are goals, not guarantees. If you want, I will credit you when the fix is released.

## What is in scope

- Escaping the Docker sandbox or reading data from the host
- Bypassing webhook signature checks or authentication
- Reading or changing another organization's or candidate's data
- Exposing secrets, tokens or GitHub App credentials
- Tampering with scores or test results from inside a submission

## Known limitations

These are documented risks and not new findings:

- Standard Docker containers share the host kernel. A kernel vulnerability could allow escape. See the README for the recommended mitigations (dedicated worker host, gVisor or Firecracker).
- Login rate-limit counters are kept in memory per API process.
- Transitive advisories in Prisma's tooling (`effect` and `mysql2`, used only via `prisma@7.10.1`; this project uses PostgreSQL, not MySQL) are mitigated via exact root `package.json` `overrides` (`effect` `3.22.6`, `mysql2` `3.26.6`) to avoid a breaking major upgrade to Prisma 8. Remove these overrides once the project upgrades to a Prisma release whose own dependencies resolve patched versions of `effect` (`>3.22.0`) and `mysql2` (`>3.24.6`).

## Good-faith research

If you follow this policy, test only against your own installation and avoid harming others' data, I will not pursue action against you for your research.
