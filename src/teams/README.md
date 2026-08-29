# ReguFlow - Microsoft Teams app package

This directory holds everything needed to publish ReguFlow into Microsoft Teams as a
**personal app** and as a **channel tab** in the Regulatory Affairs team.

| File | Purpose |
|------|---------|
| `manifest.json` | Teams app manifest **template**, schema `v1.17`. Not directly uploadable: every tenant-specific identifier is a `${...}` deployment token. |
| `color.png` | 192x192 full-colour app icon (navy field, document + approval check) |
| `outline.png` | 32x32 transparent, single-colour white silhouette for the Teams app bar |
| `build-package.sh` | Renders the template from the environment and zips it with the icons into `ReguFlow.zip`, manifest at the archive root |

`ReguFlow.zip` and the `build/` staging directory are build outputs and are not committed.

---

## 1. Build the package

`manifest.json` is a template. The build **fails loudly** unless every deployment token is
supplied through the environment, so an unsubstituted manifest can never reach a Teams upload:

```bash
TEAMS_ENV_ID=<environment-guid> \
TEAMS_APP_ID=<canvas-app-guid> \
TEAMS_TENANT_ID=<entra-tenant-guid> \
TEAMS_SSO_CLIENT_ID=<entra-app-registration-guid> \
./src/teams/build-package.sh
```

Running it with nothing set is the expected outcome for a fresh clone:

```
error: manifest.json still contains unresolved deployment tokens.
       unresolved: TEAMS_ENV_ID TEAMS_APP_ID TEAMS_TENANT_ID TEAMS_SSO_CLIENT_ID
```

The script rejects any value that is not a well-formed GUID, renders the manifest into
`src/teams/build/`, checks the rendered JSON parses, builds `src/teams/ReguFlow.zip`, prints the
archive listing, and **fails** if any entry sits inside a folder. Teams rejects a package
whose `manifest.json` is not at the archive root, which is the single most common packaging
mistake - zipping the *folder* instead of its *contents*.

Keep the values out of your shell history and out of the repository. They belong in a local
`.env` (already git-ignored) or in your CI secret store, never in a committed file.

---

## 2. Deployment tokens: what to substitute

This repository is public. A tenant id, an environment id, and an app registration id together
are a complete reconnaissance package for a real Microsoft 365 tenant, so none of them is
committed. Everything in the table below is substituted at package time by `build-package.sh`.

| Token in `manifest.json` | Substituted from | Replace with | Where to find it |
|---|---|---|---|
| `${TEAMS_ENV_ID}` (tab URLs) | `TEAMS_ENV_ID` | Power Platform environment GUID | Power Apps maker portal -> Settings -> Session details -> **Environment ID** |
| `${TEAMS_APP_ID}` (tab URLs) | `TEAMS_APP_ID` | Canvas app GUID | Power Apps maker portal -> Apps -> ReguFlow -> Details -> **App ID** |
| `${TEAMS_TENANT_ID}` (tab URLs, `tenantId=`) | `TEAMS_TENANT_ID` | Entra tenant GUID | Entra admin center -> Overview -> **Tenant ID** |
| `00000000-0000-0000-0000-000000000000` (`webApplicationInfo.id` and `.resource`) | `TEAMS_SSO_CLIENT_ID` | Entra app registration (client) ID used for tab SSO | Entra admin center -> App registrations -> ReguFlow -> **Application (client) ID** |

Why the SSO client id is the nil UUID rather than a `${...}` token: the v1.17 schema constrains
`webApplicationInfo.id` to the GUID pattern, and the committed template has to stay valid against
that schema so CI can validate it. The nil UUID
(`00000000-0000-0000-0000-000000000000`) is the RFC 4122 "no identifier" value - it cannot name a
real tenant, app, or directory object - and `build-package.sh` treats it exactly like an
unresolved `${...}` token, failing the build until `TEAMS_SSO_CLIENT_ID` is supplied.

Two values are **not** tokens, deliberately:

| Value | Why it stays literal |
|---|---|
| the GUID in the root `id` field of `manifest.json` | This is the *app's own* identity, not the tenant's. It is meant to be stable and public - changing it on an update installs a second, unrelated app, and every existing tab keeps pointing at the old one. Generate a new one (`uuidgen`) only if you fork ReguFlow into a separate app identity. |
| `contoso.sharepoint.com` (`validDomains`), the `developer` URLs | Reserved-example hosts under RFC 2606, not real infrastructure. Swap them for your SharePoint Online host and your real website / privacy / terms URLs before publishing. |

Notes:

- `webApplicationInfo.resource` follows the Teams tab SSO form `api://<host>/<client-id>`.
  Because the tab content is served from `apps.powerapps.com`, the Application ID URI on the
  Entra app registration must be set to exactly `api://apps.powerapps.com/<client-id>` or SSO
  will fail with `resourceDisabled`.
- `validDomains` must not contain a bare wildcard such as `*.sharepoint.com`. Teams store
  validation rejects overly broad wildcards, and it is not needed - one concrete host is enough.
- Do **not** delete `showLoadingIndicator: false`. Power Apps never calls
  `microsoftTeams.app.notifySuccess()`, so a tab with the loading indicator enabled hangs on the
  Teams spinner forever.

---

## 3. Sideload for testing (developer / pilot)

Sideloading requires **Custom app upload** to be enabled for your account. In the Teams admin
center: *Teams apps -> Setup policies -> Global* (or a pilot policy) -> **Upload custom apps: On**.
Policy changes can take up to 24 hours to reach a client.

1. Build the package: `./src/teams/build-package.sh`
2. In Teams, open **Apps** in the left rail.
3. Choose **Manage your apps -> Upload an app -> Upload a custom app**.
4. Select `src/teams/ReguFlow.zip`.
5. Choose **Add** for the personal app, or **Add to a team** to place the channel tab.

If Teams reports *"We couldn't add the app"*, check in this order: manifest at the archive root,
`id` is a valid GUID and not already installed under a different version, every URL is `https`,
and `validDomains` covers the host in every `contentUrl`.

---

## 4. Tenant-wide upload (admin)

1. Go to the **Microsoft Teams admin center** -> *Teams apps -> Manage apps*.
2. Select **Actions -> Upload new app** and pick `ReguFlow.zip`.
3. The app appears in Manage apps as an org-wide custom app. Set **Status: Allowed**.
4. Pin it for the regulatory group: *Teams apps -> Setup policies*, create a `ReguFlow-Regulatory`
   policy, add ReguFlow to **Pinned apps**, and assign the policy to the
   `Regulatory-Directors`, `Regulatory-Associates`, and `Document-Reviewers` Entra groups.
5. Publishing a new version means bumping `version` in the manifest (semver, e.g. `1.0.1`),
   rebuilding, and using **Update** on the existing app row. Never change `id` for an update -
   a new `id` installs a second, unrelated app and every existing tab keeps pointing at the old one.

---

## 5. How the Power Apps tab is wired in

**Personal app (`staticTabs`).** The single static tab `reguflow.personal` embeds the canvas app
directly:

```
https://apps.powerapps.com/play/e/<environment-id>/a/<app-id>
    ?tenantId=<tenant-id>&source=teamstab&hidenavbar=true
```

- `source=teamstab` tells Power Apps it is running hosted, which suppresses the Power Apps chrome
  and enables the Teams theme bridge.
- `hidenavbar=true` removes the Power Apps command bar so the tab reads as a first-party screen.
- The canvas app itself decides which of the four screens the user lands on, using the role -> screen
  map in `contracts/reguflow.contract.json` (`roles[].screens`). An Executive who opens the personal
  app sees only the Dashboard; the app does not rely on Teams to enforce that.

**Channel tab (`configurableTabs`).** Scoped to `team` / `channelTab` so it can be added to the
Regulatory Affairs channel. `configurationUrl` points at the same canvas app with
`source=teamstabconfig&teamsTabConfig=true`, which is the URL Power Apps serves its tab
configuration page from. When a channel owner adds the tab, that page runs, calls
`microsoftTeams.pages.config.setConfig(...)`, and stores the resulting content URL on the tab.
`canUpdateConfiguration: true` lets an owner re-point the tab later without removing it.

**Identity.** `permissions: ["identity"]` covers what ReguFlow actually does: read the signed-in
user (the canvas app calls `User()` to resolve role and to filter the reviewer queue). No
additional Graph scopes are requested; escalation manager lookups happen server-side inside the
Power Automate flow under its own connection, not from the tab.

`messageTeamMembers` used to be requested here and has been removed. That permission is a
*bot* capability, and this package declares no `bots` entry - the adaptive cards are posted by
Power Automate through the Workflows app, under its own connection, not by anything in this
manifest. Requesting a permission the app cannot exercise is a consent prompt users are asked to
approve for nothing, and it makes the app look like it can message people when it cannot.

**Notifications.** Reminder, escalation, approval, and celebration adaptive cards are posted by
Power Automate to the Regulatory Affairs channel and to individual chats. They are not part of
this package - no `bots` entry is declared, because Power Automate posts through the
*Workflows* app rather than a custom bot registration.

---

## 6. Manifest field limits that are enforced by validation

These are the limits Teams validation applies. The committed manifest is inside all of them;
keep it that way when you edit copy.

| Field | Limit | Current |
|---|---|---|
| `developer.name` | 32 | 28 |
| `name.short` | 30 | 8 |
| `name.full` | 100 | 48 |
| `description.short` | 80 | 58 |
| `description.full` | 4000 | 1054 |
| `staticTabs[].entityId` | 64 | 17 |
| `staticTabs[].name` | 16 | 8 |
| any URL | 2048 | 197 max (rendered) |

`accentColor` must be a 6-digit hex string with a leading `#`. It is `#1F3A5F`, the same navy
used in `color.png`, so the outline icon reads correctly against the app-bar highlight.

Beyond the length limits, the schema itself is enforced. `manifestVersion` is `"1.17"` and the
declared `$schema` is the published v1.17 document, whose root is `additionalProperties: false`.
Anything not in that document's property list is a hard validation failure - `packageName`, for
example, was valid up to schema 1.16 and was **removed** in 1.17, so a 1.17 manifest carrying it
is rejected on upload. Both the committed template and the rendered package validate cleanly
against the published schema with `ajv-draft-04` (the Teams schema is JSON Schema draft-04, which
plain `ajv` cannot compile); CI runs exactly that check on every push.
