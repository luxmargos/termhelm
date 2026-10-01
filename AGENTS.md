# Repository Agent Instructions

## Git Tag Convention

- Release tags use plain semantic versions without a `v` prefix: `MAJOR.MINOR.PATCH`.
- The tag must match the `version` field in the root `package.json`.
- Do not create `vX.Y.Z` tags.
- Before creating a release tag, run the relevant build and test checks, then commit the version bump with an imperative message such as `Bump version to X.Y.Z`.
- Push `main` to both configured remotes:
  - `origin` (GitLab)
  - `github.com` (GitHub)
- Push the plain version tag, for example `X.Y.Z`, to both remotes after pushing the commit.
- Verify that both remotes contain the tag and that it points to the intended release commit.
- Never move or delete an existing release tag unless the user explicitly requests tag correction or migration.
