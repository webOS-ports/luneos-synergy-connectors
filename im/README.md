# Messaging connectors (libpurple)

Synergy **IM** account providers for webOS, alongside the cloud/file connectors. Each brings a
modern chat network back to the stock **Messaging** app via a `libpurple` protocol plugin bridged
into webOS by **imlibpurpleservice**.

| Service | Account template | App(s) | Protocol plugin | React: recv¹ | React: send² | React: own³ | Notes |
|---|---|---|---|---|---|---|---|
| **Teams** | `com.palm.teams` | `com.palm.app.teams` | `purple-teams` | 🔨 | ✅ | ✅ | OAuth device-code → refresh_token as credential; silent re-login. Send/remove via the `emotions` message-property (`PUT`/`DELETE` `…/messages/{id}/properties?name=emotions`, body `{"emotions":{"key":"<k>","value":<ms>}}` — value is an unquoted ms number, verified by decompiling the Teams app). Built **stock** (native prpl id; transport maps `type_teams` flexibly). 🙏 has no consumer-Teams reaction → dropped via the template map |
| **Discord** | `com.palm.discord` | `com.palm.app.discord` | `purple-discord` (+ `libqrencode` for QR login) | — | — | — | QR or paste-token sign-in |
| **Telegram** | `com.palm.telegram` | `com.palm.app.telegram` | `tdlib-purple` (on TDLib) | ✅ | ✅ | ✅ | **TDLib**-based. Aggregated (replace) reaction model. Send via `add`/`removeMessageReaction`; picker emoji mapped to Telegram's set per account template (😆→😁, 😮→😱) |
| **Facebook (E2EE)** | `com.palm.gometa` | `com.palm.app.gometa` | `purple-combined` (messagix + whatsmeow, Go `c-archive`) | ✅ | ✅ | ✅ | Email + password + 2FA code. Reactions on both plaintext threads (`LSUpsertReaction` / `SendReactionTask`) and encrypted threads (whatsmeow `ConsumerApplication.ReactionMessage`) |
| **Matrix** | `com.palm.matrix` | `com.palm.app.matrix` | `purple-combined` (`prpl-matrix`, mautrix-go with end-to-end encryption) | 🔨 | 🔨 | 🔨 | Matrix ID + optional password; without one, sign-in through the browser (OAuth 2.0 device code, as matrix.org now requires) with a link and code shown in the **Matrix** chat. That chat then asks for the recovery key, or `VERIFY` to compare emoji with another of your sessions, so older messages decrypt from key backup. Replaces the old `purple-matrix` (matrix-org), which no longer logs in to matrix.org |
| **Google Chat** | `com.palm.googlechat` | `com.palm.app.googlechat` | `purple-googlechat` (+ cross-built `libprotobuf-c`) | — | — | — | Auth via 5 pasted cookies → prpl protocol options; protobuf wire format |
| **WhatsApp** | `com.palm.whatsapp` | `com.palm.app.whatsapp` | `purple-gowhatsapp` / `purple-combined` (whatsmeow, Go `c-archive`) | ✅ | ✅ | ✅ | Phone + QR/pairing link; pure-Go backend cross-compiled for arm. Send via whatsmeow `BuildReaction` |
| **IRC** | `com.palm.irc` | `com.palm.app.irc` | libpurple's own `prpl-irc` (`libpurple-protocol-irc`) | — | — | — | Nick, server, optional password (SASL PLAIN over TLS, or a server password for a bouncer). Channels are kept in the libpurple buddy list per network and joined at every sign-in; in Messaging they are under the network in the Servers tab, with **Join Channel** and hold-to-**Leave**. Typed `/commands` run as IRC commands (`/me`, `/join`, `/part`, `/nick`, `/topic`, `/msg`, …; `//text` sends `/text`). IRC keeps nothing for you while you are away: use a bouncer (ZNC, soju) for that |
| **Signal** | `com.palm.signal` | `com.palm.app.signal` | `purple-presage` (Rust `presage`, no JVM) | ✅ | ✅ | ✅ | Phone linking via QR. Send via a `presage` `DataMessage` reaction (target author resolved from the message store) |

¹ **React: recv** — reactions others place on a message, rendered as inline badges on the bubble (instead of a separate "reacted with X" message).
² **React: send** — reactions *you* place from the **Messaging app** (add / change / remove), transmitted to the network — including reactions on your **own** sent messages (the app-sent Outbox row is tagged with the network id via `webos-im-outbox-id`).
³ **React: own** — reactions that land on messages *you* sent (from the app or another client, the latter synced via the outgoing-carbon path).

Legend: ✅ confirmed on device · 🔨 built, on-device test pending · ⚠️ partial (see notes) · — not implemented

## Layout

```
_core/                       notes on the call services (README.md)
<service>/
  account/com.palm.<svc>/    account template + icons
  apps/com.palm.app.<svc>/   sign-in (validator) app
  files/sysbus/              LS2 files of its call service, where it has one
  calling/media/             call media engine (signal, teams)
telegram/plugin/tgcalls-lite/  Telegram call engine, a static library tdlib-purple links
```

## Protocol plug-ins

The plug-in sources are not in this repository. The recipes in meta-webos-ports
(`meta-luneos/recipes-support/pidgin/`) fetch each plug-in from its upstream at a pinned commit
and carry the LuneOS changes as patches next to the recipe; from here they install the account
template, the sign-in app and the call service's bus files.

| Recipe | Upstream |
|---|---|
| `purple-teams` | https://github.com/EionRobb/purple-teams |
| `purple-discord` | https://github.com/EionRobb/purple-discord |
| `purple-googlechat` | https://github.com/EionRobb/purple-googlechat |
| `purple-presage` (Signal) | https://github.com/hoehermann/purple-presage |
| `purple-combined` (WhatsApp, Facebook, Matrix) | https://github.com/hoehermann/purple-gowhatsapp (`whatsmeow`), with https://github.com/purpshell/meowcaller |
| `tdlib-purple` (Telegram) | https://github.com/UnitedMarsupials/tdlib-purple, on `tdlib` from https://github.com/tdlib/td |
| IRC | libpurple's own `prpl-irc` |
