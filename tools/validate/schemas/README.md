# Vendored third-party schemas

Schemas this repository does not own, committed so CI is hermetic.

| File | Source | Why it is here |
|---|---|---|
| `teams-manifest-v1.17.schema.json` | `https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json` | The Teams manifest gate used to fetch this at run time and **degrade to an eight-key presence test with `exit 0`** whenever the host was unreachable — which is also what a runner with no egress looks like, so the gate could pass without ever having seen a schema. Validating against a committed copy makes the result depend on this repository and nothing else. |

## Refreshing a schema

Only when `teams.manifestVersion` in the contract changes, and as a deliberate,
reviewed commit:

```sh
curl -sS -L -o tools/validate/schemas/teams-manifest-v<VERSION>.schema.json \
  "https://developer.microsoft.com/en-us/json-schemas/teams/v<VERSION>/MicrosoftTeams.schema.json"
```

Then update `KNOWN_MANIFEST_VERSIONS` and `VERSIONED_FIELDS` in
`tools/validate/checks/teams.ts` with whatever the new version changed. The
offline rules in that file are the primary gate; the vendored schema is the
second opinion that catches what those rules do not yet know about.
