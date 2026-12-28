![Heartwood — oak grain, tree rings, and circuit traces](docs/assets/heartwood-banner.jpg)

# Sapwood

> **Untested alpha:** this is Sapwood `0.16.0-alpha.1`, which bundles Heartwood
> `0.18.0-beta.28` firmware. Recovery Words v1 is available for integration
> testing, but the complete write-down, wipe, and hardware restore ceremony has
> not run. Use test keys only, keep an independent backup, and do not rely on
> this flow for funds or an irreplaceable identity.
>
> Sapwood has no single minimum firmware; individual features do. Generating
> an identity on the signer, or restoring any word count other than the legacy
> 12, needs Heartwood `0.18.0-alpha.1` or later. Phone unlock needs
> `0.18.0-beta.17`, and strongest-network WiFi selection needs
> `0.18.0-beta.22`. The bundled firmware meets all three.

[![GitHub Sponsors](https://img.shields.io/github/sponsors/TheCryptoDonkey?logo=githubsponsors&color=ea4aaa&label=Sponsor)](https://github.com/sponsors/TheCryptoDonkey)

**Shape your signer** -- browser-based local and remote management UI for the [Heartwood](https://github.com/forgesworn/heartwood-esp32) ESP32 signing device.

**Needs:** A browser with Web Serial, or Node.js 20+ for the CLI, and a Heartwood ESP32 signing device. USB for setup; Nostr relays only for remote management. No money.

Bootstrap Heartwood over USB, then leave it online in WiFi-standalone mode and manage it from Sapwood on your phone through Nostr relays. The device can sign unattended only inside exact client method/event-kind policies installed by its authenticated operator.

## Features

- **Masters** -- view provisioned master slots, npubs, and derivation modes
- **Named identities** -- type a name and the signer derives the identity from the master it already holds (nsec-tree child derivation, no secret in the browser); a signer that does not recognise the derive frame (it replies NACK) falls back to phrase/nsec entry. Sapwood detects this from the reply, not from a version number, and this repository does not record the first Heartwood release that supports derive-by-name; the bundled firmware does. Connect apps to it via the identity picker
- **Backup & restore** -- the encrypted backup file (Argon2id + XChaCha20-Poly1305, USB only, button-confirmed on the device) holds your **app pairings** (connection slots with their per-app secrets and policies) and the bridge secret, plus a non-spendable record of any bearer notes held. It carries each master's public key for matching, not its secret. A `heartwoodd` bridge can also keep one of the signer plugged into it, once Sapwood has set a passphrase for it. Other secrets use separate flows, see [backup and restore](docs/backup-and-restore.md): identity keys as typed 19/31-word recovery words with an embedded derivation and fingerprint (made at creation or import, never readable back later), the operator key as its own 12-word recovery phrase, and named identities by re-deriving them from the master and the name. Historical bare BIP-39 and 24-word key backups remain explicit legacy imports. Bearer notes themselves are deliberately excluded (restoring them twice would double-spend).
- **Clients** -- remotely create, list, revoke, and update exact client policies
- **Connectivity** -- stage and activate rollback-safe WiFi/relay changes remotely; manage saved WiFi networks (add, remove and reorder) without ever resending a stored password; Heartwood 0.18.0-beta.22 and later selects by signal strength and switches when another saved network stays clearly stronger
- **Phone handoff** -- transfer the separate operator credential to a phone with a protected QR flow
- **USB recovery** -- read password-redacted state, preserve credentials during network edits, and physically rotate only the management operator
- **Firmware** -- signed OTA updates with SHA-256 verification and progress; an update banner when newer firmware is bundled, and a quick app-only USB update for boards without an OTA slot that keeps identity, keys, and settings in place
- **Logs** -- real-time ESP-IDF log output from the device
- **Factory Reset** -- erase all keys (requires physical button confirmation)

## How it works

Sapwood supports two transports. USB bootstrap and recovery use the [Web Serial API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API). Remote management sends authenticated, encrypted management events through Nostr relays to Heartwood's outbound WiFi connection; the device exposes no inbound port and requires no cloud account or management server.

```
Browser (Sapwood)  --Web Serial-->  Heartwood               (local)
Phone (Sapwood)    --Nostr relays--> Heartwood outbound WiFi (remote)
```

The frame protocol is a TypeScript port of [heartwood-common/src/frame.rs](https://github.com/forgesworn/heartwood-esp32), with 19 tests verifying byte-level compatibility with the Rust implementation.

## Security

Master secrets never leave the ESP32: no frame reads one back out. Importing a phrase or nsec over USB does send the derived 32-byte secret from the browser to the signer, unencrypted on the cable, and Sapwood zeroes its copy afterwards. Remote mutations require the separate operator key, a device-issued one-time challenge, and the current client credential fingerprint. Exact policies fail closed: unlisted methods and event kinds cannot be signed automatically. Sapwood keeps multiple operator credentials in an additive local keyring, and a protected phone QR is built only from relays/operator state proven by the exact signer. Derive-by-name and identity import (phrase, nsec or ncryptsec) also work over relays: derive-by-name sends no secret, and an import travels NIP-44 encrypted under the operator-signer conversation key. Seed and PIN changes, trust-root changes, factory reset, and OTA remain local USB/physical operations; firmware-only flashing preserves the config partition by default.

## Quick start

Visit [sapwood.forgesworn.dev](https://sapwood.forgesworn.dev/) in Chrome or Edge, plug in Heartwood, and click **Connect USB** for the initial setup. Enable WiFi-standalone mode and use **Move management to phone** to create the protected operator handoff. Afterwards the phone can connect remotely while the device stays in another country.

### Local development

```bash
git clone https://github.com/forgesworn/sapwood.git
cd sapwood
npm install
npm run dev       # dev server at localhost:5173
npm test          # unit and component tests
npm run build     # production build to dist/
```

## Command line

The same console at a shell prompt. `sapwood` speaks the identical frame protocol over [node-serialport](https://serialport.io/): cross-platform on Linux, macOS and Windows, Node 20+, ~30ms startup.

It is not on npm (the npm package called `sapwood` is an unrelated project), so build it from a clone of this repository:

```bash
npm install && npm run build:cli
npm link                               # puts `sapwood` on PATH (or run node dist-cli/sapwood.mjs)

sapwood ports                          # list signer serial ports (--all includes the rest)
sapwood device                         # firmware, board, identities, connected apps
sapwood identities                     # slots, npubs, personas
sapwood identities remove 3            # remove an identity (typed-name confirmation, device reboots)
sapwood derive blog                    # derive an identity on-device, no secret leaves the signer
sapwood apps                           # connected apps and their permissions
sapwood apps revoke 2 --identity 0     # revoke an app slot (needs the bridge secret, see below)
sapwood logs                           # stream the device log
sapwood firmware update heartwood.bin  # OTA: button-approved, signature and SHA-256 verified
sapwood key backup                     # nsec/ncryptsec on stdin -> typed recovery words, offline, no device
sapwood operator new                   # mint an operator (management) key: phrase, pubkey, secret; offline
sapwood operator restore               # recover the operator key from its phrase on stdin; offline
sapwood backup export --out pairings.json  # app pairings + bridge secret to an encrypted file, button-confirmed
sapwood backup import pairings.json    # restore app pairings from that file, button-confirmed
```

`--json` on any command gives machine-readable output for scripting. The port is auto-detected when exactly one signer is plugged in; `--port` overrides. `apps revoke` needs an authenticated bridge session: set `SAPWOOD_BRIDGE_SECRET` or pass `--bridge-secret -` to read the 32-byte secret from stdin. `backup export` and `backup import` read the file passphrase from a prompt or stdin. The CLI never sends a master secret to the signer or asks for one, and it has no phrase or nsec import (that is a web UI flow, which sends the derived 32-byte secret over the cable). It does send the bridge secret for `apps revoke`, and `backup export` and `backup import` move a plaintext backup payload (per-app secrets and the bridge secret) over the cable, unencrypted on the wire and button-confirmed. Destructive operations still need the physical button; `key backup`, `operator new` and `operator restore` never open the device.

## Stack

- [Svelte 5](https://svelte.dev) (runes mode) -- compiles to vanilla JS, no framework runtime shipped
- [Vite](https://vite.dev) -- build tool
- TypeScript (strict mode)
- [Vitest](https://vitest.dev) -- test framework
- Web Serial API -- Chrome/Edge 89+

## Ecosystem

> For internal architecture details, see [ARCHITECTURE.md](ARCHITECTURE.md).

Sapwood is part of the Heartwood signing device ecosystem:

| Component | Role |
|-----------|------|
| [Heartwood](https://github.com/forgesworn/heartwood-esp32) | ESP32 firmware + bridge + provision CLI |
| **Sapwood** (this repo) | Web management UI |
| [Bark](https://github.com/forgesworn/bark) | Browser extension for NIP-46 signing |
| [nsec-tree](https://github.com/forgesworn/nsec-tree) | Key derivation library |

Named after the living, active layer of wood between bark and heartwood.

## Browser support

Web Serial API is required. Currently supported in:
- Chrome 89+
- Edge 89+
- Opera 76+

Firefox and Safari do not support Web Serial. BLE connectivity for portable mode is planned.

## Part of the ForgeSworn Toolkit

[ForgeSworn](https://forgesworn.dev) builds open-source cryptographic identity, payments, and coordination tools for Nostr.

| Library | What it does |
|---------|-------------|
| [nsec-tree](https://github.com/forgesworn/nsec-tree) | Deterministic sub-identity derivation |
| [ring-sig](https://github.com/forgesworn/ring-sig) | SAG/LSAG ring signatures on secp256k1 |
| [range-proof](https://github.com/forgesworn/range-proof) | Pedersen commitment range proofs |
| [canary-kit](https://github.com/forgesworn/canary-kit) | Coercion-resistant spoken verification |
| [spoken-token](https://github.com/forgesworn/spoken-token) | Human-speakable verification tokens |
| [toll-booth](https://github.com/forgesworn/toll-booth) | L402 payment middleware |
| [geohash-kit](https://github.com/forgesworn/geohash-kit) | Geohash toolkit with polygon coverage |
| [nostr-attestations](https://github.com/forgesworn/nostr-attestations) | NIP-VA verifiable attestations |
| [dominion](https://github.com/forgesworn/dominion) | Epoch-based encrypted access control |
| [nostr-veil](https://github.com/forgesworn/nostr-veil) | Privacy-preserving Web of Trust |

## Licence

MIT
