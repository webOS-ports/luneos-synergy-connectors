# Google Drive connector (DOCUMENTS-only)

A **Google Drive** (Drive API v3) DOCUMENTS connector, built to the same architecture as
Dropbox/Box/OneDrive. **DOCUMENTS-only** — Google Photos isn't reachable headlessly, so there
is no PHOTO.UPLOAD provider (see [`../../recon/google-drive.md`](../../recon/google-drive.md)).

> **Each user signs in through a Google OAuth client of their own**, as the Spotify sign-in
> takes the user's own developer app. Browsing arbitrary Drive folders needs the *restricted*
> `drive` scope, and Google caps an unverified app with it at 100 users for life, so no single
> client can serve every LuneOS user. A client of the user's own is free; its only user sees
> Google's "this app hasn't been verified" screen, and goes on past it.

## What's here

```
service/com.palm.service.gdrive/    node service on _cloudcore/node (as Dropbox, see ../dropbox/README.md)
  package.json     main: service.js; run-js-service require()s the directory and calls run()
  service.js       config.js + adapter.js into _cloudcore/node's connector(); upload/deletePhoto
                   answer NOT_SUPPORTED (DOCUMENTS only, as the old services.json had none)
  config.js        endpoints, scope, caller allow-lists, USER_CLIENT (the client types and the
                   sign-in's setup steps); a build may fill PLACEHOLDER_GDRIVE_* in
  adapter.js       Drive v3: query-based listing (files?q='id' in parents, every page), export of
                   Google-native docs, /about identity, two-step upload, trash, moves by parents
account/com.palm.gdrive.json   Synergy template: customUI validator, DOCUMENTS only
```

OAuth (PKCE plus the Desktop client's secret, `access_type=offline&prompt=consent`), the
refresh on a 401, the token store and the generic luna methods are `_cloudcore/node`'s.

## How it differs from the others (Drive is a query store, not a folder tree)

| | Box / OneDrive | Google Drive |
|---|---|---|
| Listing | children of an item id | **query**: `files?q='{parentId}' in parents and trashed=false` |
| Root | `"0"` / `"root"` | `"root"` alias |
| Folder marker | `folder` facet | `mimeType == application/vnd.google-apps.folder` |
| Download | `/content` (302 pre-signed) | `/files/{id}?alt=media`; **native docs must `export`** to docx/xlsx/pptx/pdf |
| Upload | single PUT | **two steps**: POST bytes → PATCH name + reparent |
| Secret | none / optional | **required** (Desktop client; Google treats it as non-confidential) |
| Refresh token | rotates | does **not** rotate (response usually omits it) |

The service accepts a generic `path` locator (= file/folder ID; `"root"`/empty = My Drive) so
the file-picker calls it Dropbox-uniformly. List entries add `mimeType` + a `googleDoc` flag; the
files app maps a Google-native doc to an export format and appends the extension on save.

## The user's own OAuth client

The sign-in (`com.palm.app.cloud-auth`, generic) asks the service with `getClientInfo`. While
there is no client, it shows the setup from `USER_CLIENT.setup` before Sign In. Each step has a
button that opens its Google Cloud console page in a window of its own:

1. make a project;
2. enable the Google Drive API;
3. *Branding*: an app name and support e-mail, audience **External**;
4. *Audience*: **Publish app** (left in "Testing", refresh tokens die every 7 days);
5. *Clients* → create a **Desktop app** client, and copy its client ID and secret into the
   card. Google shows the secret only when the client is made; a lost one is replaced by
   adding a new secret to the client.

**Save and Sign In** calls `setClient`, and the sign-in then goes through that client. The
Desktop client's redirect is the loopback `http://localhost/gdrive/oauth2callback`, which
needs no registering.

An **iOS** client (the card's "My client is iOS (no secret) instead") has no secret. Its
redirect is the client id turned around, `com.googleusercontent.apps.<id>:/oauthredirect`. The
engine aborts that load, and WAM catches it with a `redirectPattern` watch (a prefix watch needs
`://`). The window of the client's console page is watched the same way, so a new iOS client's
id fills itself in and the sign-in starts. A Desktop client's page is not watched: closing it
there would lose the secret. **The iOS path is not yet tried against Google from a device.**

| method | args | reply |
|---|---|---|
| `getClientInfo` | `{}` | `{ userClient, configured, source: "device"\|"image"\|null, clientId, clientType, redirectUri, types, setup }`, never the secret |
| `setClient` | `{ clientId, clientSecret?, clientType? }` | as `getClientInfo`; `BAD_CLIENT_ID`, `BAD_CLIENT_SECRET`, `BAD_CLIENT` |
| `clearClient` | `{}` | as `getClientInfo` |

The client is kept in `/media/cryptofs/com.palm.service.gdrive/oauth-client.json` (directory
0700, file 0600). An account keeps the client its tokens came from in its credentials
(`clientId`, `clientType`, `clientSecret`) and is refreshed with it, so changing the client
later does not sign existing accounts out. `getAuthorizeUrl` answers `NO_CLIENT` while there
is none. `exchangeCode`, given the `clientId` that `getAuthorizeUrl` named, answers
`CLIENT_CHANGED` if it changed in between.

A builder can still set `GDRIVE_CLIENT_ID`/`GDRIVE_CLIENT_SECRET` (meta-luneos
`cloud-synergy-connector.inc`). That client (`source: "image"`) signs in until the user gives
one, and accounts made with it refresh with it.

The service speaks HTTPS through node's own fetch; `CURL*` in config.js is only for the
on-device harness's reachability check.

## Status / caveats

- ✅ Service, both apps, template. All JS/JSON validated.
- ⏳ **Account sign-in untested on a device**: the user's-own-client setup is unit-tested
  (`tests/unit/gdrive.test.js`, `tests/unit/cloudauth.test.js`), not yet run against Google.
- ⚠️ **Unverified-app screen**: each user's own client shows it to its one user.
- ✅ Large folders are listed in full (`nextPageToken`, 1000 per page).
- ⚠️ A failed second upload step (the rename/move PATCH) leaves an "Untitled" file in My Drive, as before.
- ⚠️ For a lower-risk **read-only** build, switch `SCOPE` to `.../auth/drive.readonly` (browse +
  download work; upload is rejected by Google).
