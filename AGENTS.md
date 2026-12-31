# AGENTS.md

## Language

- Write in English: code, identifiers, commit messages, PR titles, PR descriptions and docs.
- Keep the text that end users read in the dictionaries, never hardcoded in logic. English is the source: `panel/src/locales/en.ts` for the panel and `agent/src/i18n/en.ts` for the Slack bot. Every other language mirrors the same keys in a file next to it, such as `pt-BR.ts`. Add or change a string in all dictionaries in the same change.
- Never write a company name, domain or time zone into user-facing text or defaults. They come from configuration.
- The Android app uses Android string resources: English in `values/`, Brazilian Portuguese in `values-pt-rBR/` (in `android/overlay`).

## Code

- Do not write code comments.

## Secrets

- Never write a secret, credential or token in code, logs or PRs.

## Deployments

- Keep every value of a specific deployment (names, hosts, accounts, manifests) outside this repository. The code reads them as settings and ships generic defaults.
