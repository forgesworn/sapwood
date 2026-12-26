# Changelog

All notable changes to Sapwood are recorded here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); versions are [SemVer](https://semver.org/).

## Unreleased

### Added

- **Up to 32 apps per identity, listed a page at a time.** A signer that reports
  `max_client_slots` above 16 (or advertises `list_clients_paged_v1` over WiFi)
  holds more pairings than one reply can carry, so Sapwood now reads its app
  list page by page and shows nothing if any page fails. Older firmware is
  asked exactly as before. "Slots full" and the backup restore message use the
  signer's own number rather than a fixed 16.
- **App names stop at 64 bytes**, the signer's limit, with a live count. Accents,
  other scripts and emoji take more than one byte each. Names already on the
  signer that are longer still display.
- Clear messages for a backup too large to send in one go, and for a refused
  slot list request.

- **Unlock with the boot PIN.** Sapwood could set a boot PIN but had nowhere to
  type it, and asked for a vault key instead. Over USB, the locked banner on Home
  and the Device page now asks for whichever the signer says it needs, and offers
  both when the signer cannot say (firmware before 0.18.0-beta.36). Five wrong
  PINs erase the signer, so the banner says so, each PIN is sent once, and none
  is sent to a signer that has not just confirmed it is locked. The box that sets
  a PIN is hidden while the signer is locked: it would be refused.
- **Phones that can unlock.** Device > After a power cut lists the phones
  (running Cambium 0.5.0 or later) that may unlock the signer after a restart,
  adds one, and revokes one. Adding scans the code Cambium shows (or takes it
  pasted), asks the signer over USB with one button hold, and passes the
  signer's sealed answer to the phone over its relays from a throwaway key.
  Sapwood cannot open that answer. Both sides then show the same six
  characters (spoken-token over the signer's one-off hand-off key); a mismatch
  means someone else answered the phone first. Listing and revoking also work
  over WiFi. Needs firmware 0.18.0-beta.17 or later.
- **Three plain choices for after a power cut:** no encryption, phone unlock,
  or Sapwood and PIN only, each with what it costs if someone takes the board.
  Turning encryption off, by disabling the vault key or clearing the PIN, now
  waits for the owner to tick the sentence that says every key can be copied
  off a taken board.
- A switch for the signer's own unlock message to Sapwood, the one stable tag
  a locked signer posts; phones do not need it.
- **One address.** The copy at `forgesworn.github.io/sapwood` is being retired, and a
  browser keeps its keys separately for each address. That copy now says what the
  browser has saved there and puts it in a file encrypted with a passphrase, which
  `sapwood.forgesworn.dev/#/move` adds to what is there. Nothing at the new address is
  replaced unless the owner says a signer has refused it, and nothing leaves the old
  address without a file that holds all of it. New devices are set up at the new one.

### Changed

- **Shorter app cards on Home.** Copy link, Show QR and Reconnect app are one button,
  which shows the code, the link and, for an app that has connected before, the steps.
  Each card says one thing about what its app may do instead of up to four, and the
  reminder that saved permissions are no proof of a connection stands once above the
  list. "Allow signing" no longer shows the question about disconnecting while it works.
- **Identity says where personas are managed.** Over WiFi or a bridge, the buttons that
  rename and remove one were missing without a word. It now asks for a USB connection.

### Fixed

- **A network change no longer reaches into the next session.** Changing a signer's
  WiFi or relays over WiFi can take two minutes. If the owner connected another signer
  meanwhile, Sapwood ended up showing that one while sending its changes to the first.
  The change still finishes, and leaves alone whatever was connected since.
- **Device offers a firmware file only where one can be installed.** A board with one
  firmware slot refuses any file sent to it, over the cable or a bridge, and was
  offered it all the same. The Firmware, Backup and Diagnostics sections also leave
  room at their end, as the others do.
- **Forms and errors fit a narrow phone.** The form that adds a persona ran off the edge
  of a 320 px screen, and an error with two buttons beside it was left a few letters a
  line. Four text boxes (a persona's name and its new label, the relays of a family
  recovery, and recovery words for a tethered signer) were white on the dark page.
- **"Manage from your phone" gives the true reason over the cable.** With a signer that
  trusts another operator key, or whose relays are in doubt, it blamed a WiFi session
  that did not exist and asked for a reconnection that is not needed.
- **A signer is managed with the operator key it trusts.** A browser can hold several,
  and Sapwood took its main one for every signer. A locked WiFi signer that trusted
  another ignored the vault key it was sent, Home asked for the wrong recovery phrase to
  be written down, and over USB the Operator key page said that no key matched. Home
  also asked for a backup of a key that the signer did not trust at all. Bringing in a
  key no longer says that the current one is lost: this browser keeps both.
- **A locked signer is called locked.** Over USB, Home said "Your signer is live"
  beside the banner asking to unlock it, showed a red "would not list its
  connections" error and called the app list empty. Unlocked there, it did not
  read its apps until the Apps page was opened. Home and the console now say that
  the signer is locked, and its apps appear as soon as it unlocks.
- **The Network panel works again for a signer with its radio off.** For some of
  these signers it showed the WiFi form anyway, and choosing WiFi and adding a
  relay made that form disappear, so the signer could not be moved to WiFi
  there. The cause is a fault in Svelte 5.58.1 and later, so Sapwood is built
  with 5.58.0.
- **Disconnecting an app says what the signer really did.** When the signer cuts
  an app off but cannot save that, a restart may give the app its access back.
  Over USB Sapwood only said "Revoke rejected", and over WiFi the warning was
  gone within seconds. A notice now says so on every screen, with what to do and
  a button to try saving again where that can help. It goes when the change is
  saved, when it is dismissed or when the page is reloaded. Over USB and WiFi
  the same goes for narrower permissions and withdrawn consent.
- **"Disconnect all apps" over a bridge disconnects them.** Every bridge but the
  Pi's was sent nothing, and Sapwood reported success. A single refused
  disconnect over a bridge is now reported too, and it is no longer called
  refused when the signer was busy or never answered. Trying again clears the
  last error.
- **"Disconnect all apps" keeps to the identity it was asked for.** Choosing
  another identity while it ran over USB or a bridge turned the remaining
  disconnects on that identity's apps, and over WiFi it stopped part-way without
  saying so. It now finishes where it began, even if you leave the page. If it
  has to stop, a notice on every screen says how far it got and why.
- **Errors over WiFi no longer vanish.** When a change was refused or got no
  answer, the reason was gone within about four seconds, at the next status
  read. It now stays until you dismiss it, try again or disconnect. If the
  signer also stops answering, that is shown as well, not in its place. When
  "Retry connection" fails, Sapwood says why. Errors over USB and a bridge can
  be dismissed too.
- **Errors show where you can see them.** They were only at the top of the page,
  out of sight of a button further down. While a signer is connected they now
  stay at the top of the screen, as its button prompts do, until you dismiss
  them, try again or disconnect. "Reconnect" after a USB error is offered in
  Advanced as well as on Home.
- **Errors over a bridge stay too.** Sapwood checks a bridge every three
  seconds. A check that failed replaced the reason a change had failed, and came
  back after you dismissed it. It now has a line of its own, which goes when the
  check works again. Sapwood also says when the signer has stopped answering the
  bridge, as with its cable pulled, or the bridge is locked. It used to show the
  old lists and say nothing, or say the signer had no identity when it had not
  been able to read them.
- **A lost bridge connection ends once.** Checks left hanging, as when the
  bridge's computer sleeps, could disconnect you again after you had connected
  again, and each log line could arrive twice. In Safari, Sapwood kept showing a
  bridge that had stopped as connected.
- **Home no longer calls a quiet signer live.** Over WiFi or a bridge, it went on
  saying "Your signer is live" after a status check had failed. It now says "Last
  check failed" until one works.
- **Moving from the cable to WiFi lets go of the USB port.** Sapwood kept it open,
  so no other program could use it until the page was closed. Disconnecting while
  a picture was being sent could leave it open too. If the cable is opened again
  before WiFi connects, WiFi no longer takes over.
- **Connect goes over WiFi when the cable is busy.** With another program on the
  signer's USB port, "Connect to my signer" stopped at the error, though it was
  meant to try WiFi next. It now does, and says why. If Sapwood knows several WiFi
  signers it cannot tell which one is on the cable, so the button offers the last
  one you used.
- **App details no longer disappear between phone and desktop widths.** On an
  upright tablet, a phone held sideways or in a narrow window, the buttons on
  Home's app cards left no room for the app's name and details, and could cover
  them. They now sit below, as on an upright phone. The Apps page does the same
  in a narrow window, and "Set up a new device" no longer runs off the edge of
  the connect screen.
- **A board whose updates are paused is no longer called up to date.** The Heltec
  V3 and V4 have had no new firmware since 0.18.0-beta.39, yet Sapwood told their
  owners "Your signer is up to date". It now says that updates for the board are
  paused, which firmware is its newest and which release leaves it out. The
  installer says so on the board's card. The notice goes when a release includes
  the board again.
- **Sapwood offers firmware only to a board it knows.** To any other it offered
  the Heltec V4's: always over a bridge, which does not say what board it has,
  and over USB until the signer had answered, or if it never did. A signer on
  0.10.0 or later refuses another board's firmware, but "Update over USB instead"
  did not check, so it could have put the wrong one on a T-Display or ESP32-C6.
  Sapwood now says what it does not know, and how to update instead.
- **Installing over USB checks the chip first.** The browser's port chooser can be
  pointed at any board, and Sapwood wrote to whichever it was given, wiping it
  first if asked to. It now compares the chip with the board you chose and stops
  before anything is erased or written if they differ. A Heltec V3 and V4 have
  the same chip, so this cannot tell them apart.
- **Firmware is "Up to date" only once that has been checked.** The Device page
  said so while it was still checking, and went on saying it when the check
  failed. It now says that it is checking, or that it could not check.
- **Diagnostics is "OK" only when there is something to go on.** It said so
  without a single reading, which is always the case over a bridge. It now says
  "No readings", and "Needs a look" after the signer restarted itself to recover
  or trimmed its report for lack of memory.
- **The update screen says when its list of firmware did not load.** It said "No
  bundled firmware was found" and pointed to installing your own file, both then
  and while the list was still loading. There is now a button to try again.
- **After an update, the Device page shows the version the signer reports.** After
  an install over USB it claimed the version bundled for the board, even for your
  own file, and could call that confirmed from a reading taken before the install.
  Sapwood now asks the signer again once it has restarted.
- **A locked signer is not offered an update it would refuse.** A V3 or V4 locked
  with a PIN or a vault key takes no firmware over USB. Sapwood offered it all the
  same, told you to hold the button for a minute, then closed the connection. It
  now says the signer is locked, and offers the update once it is unlocked. It
  also notices when an update leaves the signer locked again. Boards with one
  firmware slot still update while locked. `sapwood firmware update` reports the
  refusal at once.
- **Changes go through after an unlock over USB.** A signer ends its USB session
  when it unlocks. Sapwood went on as if that session were still open, so the
  signer refused the next change, such as disconnecting an app, until you
  reconnected. Sapwood now opens a new session by itself. It does the same once it
  sees that a phone has unlocked the signer, or that a restart has locked it.
- **Disconnecting an app on a Pi disconnects that app.** Sapwood named it by its
  place in the list, which shifts when another app is approved or removed, so a
  list that had moved could cut off the wrong one.
- **Permission changes over a bridge say what the signer did.** The Apps page
  ignored the answer, so a refusal, a busy signer or a lost connection looked
  like success. It now gives the reason, warns about a change the signer made
  but could not save, and says when it is not known whether a change was made.
  "Allow all" now works over heartwoodd: the signer asked for its button, then
  changed nothing. So does renaming an app, which did nothing at all. Renaming
  an app on a Pi now sends its kind limits too, as leaving them out could lift
  them. Switching an app between AUTO and MANUAL on a Pi, which did nothing, now
  says the bridge does not support it.
- `sapwood apps revoke` no longer reports an empty slot as revoked.
- **A refused connection list over USB now says why.** Firmware with
  heartwood-esp32 #279 names the reason when it cannot send its connection
  list (`slot list too large`, `low memory`), and Sapwood showed "Slot list
  read denied" or "The signer would not list its connections." whatever it
  said. Both reads now put the reason in words; a bare NACK from older
  firmware reads "The signer would not list its connections."
- **Unlocking a locked signer no longer takes two goes.** Over USB, Sapwood
  waited 35 s for the unlock ACK, but the signer only answers once every sealed
  identity is unsealed — measured at 73.8 s for three (heartwood-esp32 #118).
  The first attempt timed out, the serial session was closed on that timeout,
  and the second attempt existed only to hear "already unlocked". The wait is
  now sized per sealed identity, Sapwood asks which identities are sealed
  before sending the key (an already-unsealed signer answers instantly instead
  of paying the KDF again), and the banner says how long to expect.
- **Locked WiFi signers are now unlockable from a fresh dial.** The "Signer
  is locked" banner only appeared if Sapwood had been connected when the
  signer rebooted; dialling a signer that was already locked left `mode` at
  'none' and the announcement was heard but never shown. The failed dial now
  remembers its target so the banner, the stored vault key and the delivery
  all work, and after delivery Sapwood keeps dialling for up to five minutes
  while the signer unseals and rejoins its relays, instead of promising a
  recovery that never came.
- **The relay reconnect no longer quits mid-unseal.** A locked board
  re-announces every 60 seconds and relays forward those ephemerals for a few
  seconds more, so one arriving just after the vault key was delivered looked
  like a failed unlock and abandoned the reconnect while the board was still
  unsealing (seen on hardware: the device reached two of three identities
  unlocked before Sapwood gave up). The reconnect now silences the watcher for
  the unseal budget, stops each failed probe from re-arming it, and treats an
  announcement as a real "still locked" signal only past that budget.
- **Phone links from a copy that is not at the top of its site.** They left out the
  path, so a QR code made at `forgesworn.github.io/sapwood` opened nothing.

## 0.15.0 — 2026-08-14

Works through a field tester's full feedback batch, paired with Heartwood
firmware v0.16.0. (Versions 0.12–0.14 shipped without changelog entries;
this entry resumes the record.)

### Added

- **Quick USB update for boards without an OTA slot** (T-Display, C6): writes
  only the firmware region behind the signed-manifest gate, so identity, keys
  and Wi-Fi settings stay on the device — no wizard, no re-entering networks,
  no recovery words. Dual-slot OTA on the 4 MB boards was measured out: the
  largest possible slot is 1,966,080 bytes and the app image already fills
  98.9 % of it.
- **Fallback WiFi networks**: add, remove, reorder and promote an ordered
  list of networks over USB or the relay-staged path. Per-SSID `keep`
  semantics mean reordering never resends a stored password; the staged
  transaction's trial and commit verification model the redacted list
  exactly. Gated on firmware that reports a `networks` array.
- **Update discoverability**: a banner on the device panel when the bundled
  firmware is newer than what the signer reports, and a device-confirmed
  version line after the update completes.

### Fixed

- The bridge-path OTA approval prompt was synchronously overwritten before it
  ever rendered — clicking update appeared to do nothing. The waiting and
  verifying phases now also show a live progress sweep.
- The flasher releases DTR/RTS before closing the serial port. Left asserted,
  a CH9102/CP210x bridge pins GPIO0 low and the freshly flashed device looks
  dead (buttons ignored, display asleep) until the cable is replugged.
- The reflash flow says **up front** — on the review step, before flashing —
  that a non-erase flash keeps the existing identity and needs no recovery
  words, instead of only after the reset.
- The board picker names the TTGO/TENSTAR T-Display clones, and the network
  form is visually grouped with its Save button.

## 0.11.3 — 2026-07-14

Remote phone management now survives signer reconnect timing and reports the
real connection stage, while bundled Heartwood firmware gives clear on-device
feedback throughout a network change.

### Fixed

- Protected phone handoff republishes a fresh, idempotent authenticated status
  read every five seconds until the signer answers or the 45-second deadline
  expires, covering both missed requests and lost responses without ever
  retrying a mutation.
- Pairing QR codes export only the active relay route read back from the exact
  signer. In-progress network trials and stale browser routes fail closed.
- The mobile connection screen reports relay opening, signed request publish,
  signer wait, and authenticated response stages without exposing relay URLs,
  keys, or device identifiers. Older iPhone WebKit no longer depends on
  `Promise.any` or `AbortSignal.throwIfAborted`.
- Mobile WebKit handoff coverage now runs in CI alongside Chromium.
- **Bundled Heartwood firmware → v0.12.1.** Network confirmation is a neutral
  device screen instead of a red error; Saving, Joining WiFi, Opening relay,
  Online, failure, cancellation, and rollback each redraw a clean full frame.
  WPA3-capable networks are supported without dropping WPA2 compatibility, and
  stalled WebSocket upgrades now fail over on an absolute deadline.

## 0.11.2 — 2026-07-13

Cellular handoff now proves a real relay path and survives mobile network
changes instead of sitting on an optimistic connection spinner.

### Fixed

- Remote pairing now waits for at least one actual relay WebSocket before it
  publishes the authenticated status request. A failed socket can no longer be
  mistaken for a successful relay connection.
- Relay ping and reconnect support keeps the phone session alive across
  Wi-Fi-to-cellular transitions and transient mobile-network drops.
- A protected handoff stops after 45 seconds, cancels its underlying transport,
  and offers a clean retry. Returning from a suspended mobile browser also
  enforces the wall-clock deadline, and stale attempts cannot change device
  state later.
- Once the signer answers the authenticated status check, the connected phone
  screen appears immediately while the app list finishes loading in the
  background.

## 0.11.1 — 2026-07-13

Phone handoff now behaves like remote management, not a desktop connection
picker.

### Fixed

- A protected pairing QR now shows a dedicated internet-connection state after
  unlock, authenticates with the exact imported operator key, and exposes a
  safe retry if the signer does not answer. Early relay failures are no longer
  swallowed behind a misleading “disconnected” screen.
- The phone-sized disconnected view is remote-only: it explains that either
  cellular or Wi-Fi works and omits USB setup and local-bridge controls.
- Remote connections are labelled as internet/remote connections rather than
  implying that the phone must share the signer's Wi-Fi.

## 0.8.10 — 2026-06-23

Bundled firmware v0.9.4 — during on-device restore, **hold now goes back** one
choice (so overshooting a letter is a single hold to correct, not a full lap of
the ring, and no longer jumps back a whole word). Hold on the first choice still
deletes the last letter. Builds on v0.9.2/v0.9.3.

## 0.8.9 — 2026-06-23

Bundled firmware v0.9.3 — once a word during on-device restore resolves to a
single match, a **single tap accepts it** (no double-tap needed; the legend
shows "tap=pick"). Builds on v0.9.2's restored tap/double-tap/hold gestures.

## 0.8.8 — 2026-06-23

Bundled firmware v0.9.2 — restores the original on-device restore gestures:
**single tap = next, double-tap = pick, hold = delete**. Delete is a direct
hold again (no DELETE item to cycle to); on the review screen a hold pages back.
This reverts the v0.8.1 hold-to-select / v0.9.1 double-tap-only experiments,
which were worse on the physical button.

## 0.8.7 — 2026-06-23

Bundled firmware v0.9.1 — on-device restore now selects with a **double-tap**
instead of a hold. A single press of any length just advances to the next
choice, so lingering on the button can no longer pick the wrong thing; the
fiddly hold-to-delete is gone. The deliberate 2-second save-hold at the end is
unchanged.

## 0.8.6 — 2026-06-22

Bundled firmware v0.9.0 — on-device personas now derive under the canonical
`nostr:persona:<name>` namespace (PROTOCOL v1.1 §3.1), so a persona derived on
the signer matches the same persona in signet, the nsec-tree library, and the
nsec-tree CLI. The previous `persona/<name>` derivation is gone; raw
`heartwood_derive` (arbitrary purpose) is unchanged.

## 0.8.5 — 2026-06-22

Bundled firmware v0.8.1 — a much friendlier on-device restore.

### Changed

- **Bundled firmware → v0.8.1.** On-device recovery-phrase restore is reworked:
  two gestures (**tap** = next choice, **hold** = pick — DELETE is a choice in the
  ring), and a **review-and-edit** pass over all 12 words so a wrong word can be
  found and fixed in place instead of backspacing through everything. Update an
  existing signer to it from the Update-firmware screen.
- **`sync:firmware` pins bootloaders.** It now writes a board's bootloader /
  partition table only when absent (a `--force` flag overwrites), so a routine
  app refresh never swaps a flash-proven bootloader for a byte-different CI
  rebuild. This release updates only the app images + `version.json`.

## 0.8.4 — 2026-06-22

Fresh-flash a Heltec V3 from the browser.

### Added

- **V3 can now be flashed fresh, not just OTA'd.** The release publishes each
  board's bootloader and the shared partition table alongside the app, and
  `sync:firmware` lays all three out under `public/firmware/<board>`. The V3
  bootloader, app and partition table are a coherent CI-built set (the partition
  table is byte-identical to V4's proven one). Select "Heltec WiFi LoRa 32 V3"
  in Flash and go. *(Best confirmed on V3 hardware — it has not been flash-tested
  on a physical V3 here.)*

### Changed

- **`sync:firmware` now places `bootloader.bin` + `partition-table.bin`** per
  board (verifying every SHA-256), not just `app.bin`.
- **V4 is untouched.** Its proven bootloader is kept as-is — the CI toolchain
  produces a byte-different (benign) bootloader, and there was no reason to make
  you re-test a working signer.

## 0.8.3 — 2026-06-22

Multi-board firmware — V3 alongside V4.

### Added

- **Bundled V3 firmware (v0.8.0).** The release now builds every board, and
  `sync:firmware` pulls each board's image, so a Heltec V3 signer can be updated
  over USB just like a V4. (Fresh-flashing a V3 from the browser still needs its
  bootloader/partition images — a separate follow-up; V3 OTA works today.)

### Changed

- **`sync:firmware` is board-agnostic** — it reads the per-board manifest and
  places each image under `public/firmware/<board>`, verifying every SHA-256.

## 0.8.2 — 2026-06-22

Version-aware firmware updates, and firmware that no longer drifts.

### Added

- **One-click "update to vY".** The update screen now shows the version your
  signer is running versus the version bundled here, and updates in one click —
  no `.bin` hunting. (Hand-picking a file is still available under "Advanced".)
- **`npm run sync:firmware`.** Pulls the published firmware (`app.bin` +
  `version.json`) from a heartwood-esp32 release into `public/firmware`,
  verifying the SHA-256. This replaces hand-copied binaries, so flashing and OTA
  always ship the current build.

### Changed

- **Bundled firmware refreshed to v0.8.0** — so a freshly flashed signer now
  includes on-device seed restore.

## 0.8.1 — 2026-06-22

Firmware-update polish, clearer keys, and accessibility.

### Changed

- **Firmware update is now owner-grade.** Plain-language status and errors (no raw
  state names or hex codes), design-system styling, and — crucially — clear
  guidance for updating an already-deployed **WiFi signer**: it walks you through
  putting the device in USB mode ("Hold PRG = USB" at boot) instead of offering an
  upload button that can't work over the relay. The transfer logic moved to a
  unit-tested `lib/ota.ts`.
- **"Two phrases" confusion fixed.** The flash screen now spells out that your
  **operator phrase** is different from your signer's own **recovery phrase** (which
  appears on the device's screen), and suggests labelling them so they aren't mixed up.

### Fixed

- **Accessibility:** removed the `autofocus` attribute (now a focus action) and the
  invalid nested `<button>` in the signing-permissions header. `svelte-check` is now
  clean — **0 errors, 0 warnings**.

## 0.8.0 — 2026-06-22

Restore an existing identity — entirely on the device.

### Added

- **Restore from your 12 words.** The setup flow now offers restoring an existing
  recovery phrase alongside creating a fresh one. The phrase is entered **on the
  device's own screen** with its button — single-tap to change the highlighted
  letter, double-tap to choose it (the word fills in once it's certain), hold to
  delete. Nothing is typed into or sent from the browser; the device validates
  the BIP-39 checksum, shows the resulting account for you to confirm, and only
  then stores it. The browser just triggers the flow and learns the public npub.
  Requires firmware with `RESTORE_IDENTITY` (0x58).

### Changed

- The first-identity intro now leads with two clear doors — **Create a fresh
  identity** and **Restore from my 12 words** — with the raw-key (nsec/bunker)
  path moved to a quieter "Advanced" link.

## 0.7.2 — 2026-06-22

Foundation hardening — fixes a crash and stops broken code shipping.

### Fixed

- **Advanced › Clients no longer crashes** when fetching a connection's bunker
  URI. A half-finished helper referenced undefined variables, throwing a
  `ReferenceError` at runtime (the production build didn't catch it). Removed the
  dead code; the inline per-client "URI" reveal was already the real path.

### Changed

- **`svelte-check` now runs in CI**, so TypeScript errors can no longer ship to
  production (this class of bug previously slipped through because only the
  bundler — which ignores undeclared globals — ran). Cleared the 13 pre-existing
  type errors across the codebase.

## 0.7.1 — 2026-06-22

### Fixed

- **You can now copy the bunker connection link.** After "Connect an app", the
  result showed only a QR code and a copy button — the link itself wasn't
  on-screen, and if the browser blocked the one-click copy (insecure context /
  permissions) there was no way to get it. The bunker link is now shown as
  **selectable text** (tap to select the whole thing) and the copy button has a
  fallback, so you can always paste it into another app. Same fix applied to the
  relay Clients view's copy buttons.

## 0.7.0 — 2026-06-22

Manage a WiFi signer over the USB cable — no more hold-PRG dance.

### Added

- **A WiFi signer now answers over USB as well as over its relay.** Previously a
  provisioned WiFi signer booted into a relay-only loop that ignored the cable,
  so plugging it in led to "this signer runs over WiFi" (or, before that, a
  dead-end). The bundled firmware now also polls USB from inside the relay loop,
  so when you plug it in you can see and manage it over the cable — list its
  identity, and create / list / update / revoke / get-URI for client
  connections — concurrently with WiFi/relay. Requires the firmware shipped with
  this release.

### Notes

- Master-changing operations (add / remove / generate an identity), OTA and
  network-config changes stay USB-only — the device replies asking you to hold
  PRG at boot for those, because they'd disturb the live relay subscription.
- USB management in WiFi mode is a touch less snappy (~1s per step) since the
  device interleaves it with serving the relay.

## 0.6.5 — 2026-06-22

Feedback while a new identity is being created, and a familiar save gesture.

### Changed

- **The device now shows "Working — creating your keys…" the moment you start
  generating**, instead of sitting on the previous screen for the few seconds
  the entropy draw, key stretch and derivation take. The browser's naming step
  says the same and points you at the device's screen. Requires the bundled
  firmware.
- **Saving the recovery phrase uses the same 0–100% hold bar as signing.** After
  you've stepped through the 12 words, holding the button fills a progress bar to
  100% to save (a short tap re-shows the words to re-check) — matching the
  approval gesture used elsewhere on the device.

## 0.6.4 — 2026-06-22

Hardens the randomness behind on-device key generation.

### Security

- **The recovery seed now comes from a guaranteed hardware entropy source.**
  The device generates the master seed before its Wi-Fi radio starts, and the
  ESP32's RNG is only a *true* random source while a hardware entropy source is
  live. The bundled firmware now switches on the chip's analogue-noise source
  for the seed (and the USB connection-slot secret) draws, so the 12 words are
  backed by real hardware entropy — all on-device, nothing supplied by or
  visible to this computer. No user action and no "wiggle the mouse" step is
  needed. Requires the firmware shipped with this release.

## 0.6.3 — 2026-06-22

Readable recovery phrase, smoother flash progress, and a way to set up the
next device.

### Changed

- **The recovery phrase is now shown one big word at a time.** All 12 words
  crammed onto the device's little screen were too small to read. The bundled
  firmware now displays them **one large, numbered word at a time** ("WORD 3 OF
  12") — tap the device button to step through, write each down, then hold the
  button to save (a tap on the final screen re-shows them so you can re-check).
  The guided "write it down" step now explains this. Requires the firmware
  shipped with this release.
- **Flash progress no longer leaps to 50% instantly.** Progress is now weighted
  by bytes, so the tiny bootloader and partition table barely move the bar and
  the ~1.8 MB firmware fills it smoothly, instead of jumping 0 → 50% before the
  real work starts.

### Added

- **"Set up another device"** links on the post-flash "finish your signer" card
  and the "your signer has an identity" screen, so you can flash the next one
  without hunting for the way back.

## 0.6.2 — 2026-06-22

Stops a provisioned WiFi signer, plugged into USB, from offering a dead-end
"create an identity" flow.

### Fixed

- **A signer that already has an identity is no longer asked to make another
  over the cable.** A provisioned WiFi signer boots straight into its relay loop
  and never listens on USB, so the browser's `PROVISION_LIST` got no reply — and
  Sapwood mistook "no reply" for "no identity", offered to create one, and that
  request then timed out ("no response from device"). On USB connect Sapwood now
  **probes** the device: a fresh or USB-mode signer answers (list or NACK) and
  proceeds as before; a silent one is recognised as a WiFi signer.

### Added

- **"This signer runs over WiFi" guidance.** When a silent (WiFi) signer is on
  the cable, Home now explains it's already set up and offers a one-click
  **Manage over WiFi** for devices you've used before — plus a tucked-away
  "set it up over the cable again" note covering the hold-PRG / RESET escape
  hatch, for re-provisioning or wiping.

## 0.6.1 — 2026-06-22

Fixes the on-device recovery phrase never appearing on screen.

### Fixed

- **The 12-word phrase now stays on the device's screen until you confirm.**
  In 0.6.0 the device drew the recovery phrase and then immediately redrew its
  idle/boot screen (and a WiFi signer rebooted ~1s later), so the words flashed
  and vanished — "no words actually got shown on the device". The firmware now
  holds the phrase on the OLED and waits for a deliberate **2-second button
  hold** before continuing, so you have as long as you need to write it down.
  Requires the bundled firmware shipped with this release.

### Changed

- The "Write down the words" step now tells you to **press and hold the button
  on the signer until its screen says "Saved"** (then a WiFi signer reboots and
  joins your network), matching the new firmware behaviour.

## 0.6.0 — 2026-06-22

The master recovery phrase is now generated and shown **only on the device** —
never in the browser.

### Changed

- **Your signer creates its own recovery phrase, on its own screen.** "Create a
  fresh identity" no longer generates the 12 words in the browser. Sapwood asks
  the device to generate (a new GENERATE_IDENTITY command carrying no secret);
  the device draws its own entropy, derives the master, and shows the 12-word
  phrase on its **OLED** for you to write down. The phrase never touches this
  computer — only the public npub comes back. The guided flow is now: name it →
  the device generates + displays the phrase → confirm you've written down the
  words shown **on the device** → done.
- **Firmware ships with the app.** The flasher's firmware binaries are no longer
  gitignored/hand-pushed — they're committed and deployed with the site, so the
  live flasher always serves the matching firmware.

### Note

- Importing an existing recovery phrase or nsec is unchanged (Advanced ›
  Provision) — that key legitimately originates outside the device.

## 0.5.4 — 2026-06-22

### Changed

- **Readable on desktop.** The admin was a narrow 860 px column of small, dim
  text. Now: a wider **1100 px** layout, a larger **18 px** base so the whole UI
  scales up, and **brighter** secondary/tertiary text (the muted grey actually
  failed contrast on the near-black background). The mobile layout is unchanged —
  full-width cards, no overflow.

## 0.5.3 — 2026-06-22

### Changed

- **"Press RESET" is now an unmissable step after flashing.** The ESP32-S3's USB
  doesn't reliably auto-reboot after a flash, so the success screen now leads with
  a prominent *"Now press the RESET button on the board"* callout (heading changed
  to *"Your signer is flashed"* — it isn't live until it restarts), and the
  console's finish-setup card says to press RESET if the signer isn't found.
- **Visible version.** The footer now shows the running build (e.g. *Sapwood
  v0.5.3*) so you can confirm a deploy landed and you're not on a cached older tab.

## 0.5.2 — 2026-06-22

### Added

- **One-click Reconnect.** When a USB signer hits an error — e.g. after you press
  RESET to recover a device that didn't reboot after flashing — the error banner
  now offers a **Reconnect** button. One tap re-picks the port and carries on,
  instead of having to Disconnect and reconnect by hand.

### Fixed

- **Gesture-safe reconnect.** Reconnecting now requests the serial port *before*
  tearing down the previous session, so Chrome doesn't reject it for lacking a
  user gesture (and the UI no longer flashes back to the picker mid-reconnect).
  Initial connect is unchanged.

## 0.5.1 — 2026-06-22

Setup reliability: a serial write could lock up the connection and strand you
mid-setup, and the three Advanced provisioning styles weren't explained.

### Fixed

- **"WritableStream is locked" / stuck setup.** Serial writes are now serialised,
  so two overlapping writes (e.g. the masters + slots refresh that both fire on
  connect) no longer collide with *Cannot create writer when WritableStream is
  locked* — the error that stranded setup with no way back in. A stalled write now
  times out and aborts the writer instead of wedging the connection forever, and
  disconnect always resets cleanly so you can reconnect and return to setup.
- **Clearer "device didn't respond" guidance.** When the device doesn't answer —
  most often because it didn't reboot after flashing and is still in the bootloader
  — you now get *"press the RESET button on the board… then reconnect"* instead of
  a cryptic timeout.

### Changed

- **Advanced › Provision explains the three styles.** Each option now says what it
  does and — crucially — whether your signer keeps your existing npub (*Existing
  nsec — sign as-is*) or gets a brand-new derived address (*Recovery phrase* and
  *Existing nsec — derive a new key*). The confirm step calls out which to expect,
  so you can't silently end up on the wrong identity.

## 0.5.0 — 2026-06-21

Back the operator key — your sole authority to manage a WiFi device over
relays — with a written-down recovery phrase, so it is no longer trapped in
one browser.

### Added

- **Operator recovery phrase.** The operator key (`op_mgmt`) is now derived from
  a 12-word BIP-39 phrase (NIP-06 path `m/44'/1237'/0'/0/0`) instead of being an
  opaque random secret stuck in one browser's `localStorage`. Write the words
  down and you can restore the exact same operator key on any device. The flasher
  shows the phrase on the "your signer is live" screen ("write these 12 words
  down"); **Settings › Operator Key** reveals/backs up the phrase and restores
  from one. The phone-handoff QR still carries the *derived* secret (compact,
  same authority) — the phrase is the human backup.

- **Guided post-flash handoff.** A freshly-flashed device no longer dumps you at
  the generic connect picker (whose biggest button — *Set up a new device* — sent
  a just-flashed newcomer back to the flasher). The console now leads with a
  single obvious card: *"✓ Flashed! Now let's finish your signer"* and one button,
  *Connect to my new signer →*, with *Connect a different way* as the escape hatch.
  The flasher's own success screen ends with *Continue setup →* and sets
  expectations ("next we'll name it and make its keys").

### Changed

- **Less jargon on the success screen.** The "your signer is live" screen now
  leads with the recovery phrase to write down; the technical `NOSTR_SECRET_KEY=…`
  (for connecting bray) moves behind an *Advanced* disclosure.
- **Raw-hex operator import demoted to Advanced.** Restoring an operator is now
  phrase-first; pasting a 64-hex secret lives behind an *Advanced* disclosure
  (a raw secret has no phrase, so it's for matching a device flashed elsewhere).
- Operators created before this release (raw-hex, no phrase) keep working
  unchanged — a device already flashed with one is still manageable. Rotating to
  a phrase-backed key mints a new key and needs a re-flash.

### Security

- The device side this pairs with (heartwood-esp32) now **persists its kind-24134
  replay seen-set across reboots** (NVS), closing a window where a management
  command captured off the relay could be replayed after the device restarted.
  The guard keys on the request's inner (encrypted) id, so it cannot be forged or
  altered without the operator secret.

## 0.4.2 — 2026-06-21

Make the *Connect over your network* (WiFi) form readable, and let you point at a
device by `npub1…` **or** a NIP-05 name.

### Added

- **NIP-05 names in WiFi connect.** The device address box now accepts a name like
  `you@example.com` as well as an `npub1…` or hex key. The name is resolved to the
  device's key only when you press **Connect** — never while you type — so no
  passive lookup leaks your IP. If the name advertises its own relays and the relay
  box is empty, those are used.

### Changed

- **Roomier, self-explaining WiFi connect.** The relay form no longer borrows the
  bridge form's cramped fixed-width inputs. It now has full-width, labelled boxes
  with numbered steps and plain-language hints: what your device's address is
  (an `npub1…` or NIP-05 name, *safe to share, like a postal address*) and what a
  relay is (*a shared postbox on the internet — your browser drops off a message
  and the device picks it up*). The known-device picker prefills a real `npub1…`
  instead of raw hex, so the on-screen hint matches what you see.

## 0.4.1 — 2026-06-21

Home polish: one signer panel instead of two, and no jarring browser dialogs.

### Changed

- **One connection panel on Home.** The technical *CONNECTED · WIFI — …* row no
  longer stacks above the *Your signer is live* card. The signer card now owns
  the connection state ("Connected over WiFi/USB cable") and the **Disconnect**
  action; the picker only shows when disconnected or in Advanced. A device with
  no identity yet keeps a slim connection line above the setup flow.
- **In-app disconnect confirmation.** Disconnecting an app now asks inline on the
  card (*Disconnect this app? · Yes, disconnect · Cancel*) instead of a native
  `confirm()` dialog, so the flow stays in Sapwood's own look.

## 0.4.0 — 2026-06-21

Closes the first-run gap: a brand-new device, just flashed, has no identity yet,
and creating one was buried in Advanced with no "generate a fresh key" path. Now
Home walks a newcomer through it, and the connect surface speaks plain English.

### Added

- **Guided first identity** — when a connected device has no identity yet, Home
  leads with a calm setup flow: generate a fresh **recovery phrase**, write it
  down (confirmed before you continue), name the signer, review its public
  address, and write it to the device over USB. A WiFi signer then hands off to
  *Manage over WiFi* automatically. Power users with an existing key still take
  *I already have a recovery phrase or key* through to Advanced › Provision.
- **`generateMnemonic`** in the provision library — the first time Sapwood can
  create a brand-new identity, not just import one (12-word BIP-39, 24 optional).

### Changed

- **Plain-language connect surface.** *Connect USB* → **Connect by USB cable**,
  *Connect WiFi (relay)* → **Connect over your network**, and the bridge option
  moves behind an *Other ways to connect* disclosure (kept, just demoted).
- The disconnected console no longer shows *Set up a new device* twice — the
  prominent button stays; the duplicate header link is gone.

### Tests

- New pure-logic units (`first-identity`, `generateMnemonic`), a component test
  for the whole first-identity flow (generate → confirm → write over a mocked
  USB → WiFi handoff, plus NACK handling), Home coverage for the no-identity
  branch, and E2E for the guided setup surface and the de-jargoned connect
  options. 204 unit + 15 E2E, green.

## 0.3.0 — 2026-06-21

A guided admin to match the guided flasher: once connected you land on a warm
**Home** instead of the bare cockpit, with the full power surface one tap away.

### Added

- **Guided admin Home** — the default connected view. Shows your signer in plain
  language (with a one-tap rename), makes **Connect an app** the obvious next
  step, lists what is connected, and carries the *manage from your phone* QR.
- **Connect an app flow** — name it → choose what it can sign (presets:
  *Everything*, *Posting only*, *Messages only*, or *Let me choose*) → a QR to
  scan straight into the app. Works the same over WiFi (relay) and USB.
- **Advanced toggle** — the full nine-tab cockpit (Masters, Clients, Provision,
  Connectivity, Firmware, Logs, Settings, Danger) is unchanged, now tucked behind
  an *Advanced ⚙* switch and reachable from Home.
- **Disconnect all apps** — a single Danger-zone action to revoke every connected
  app at once (the signer and its keys are untouched).
- **Rename your signer** — a friendly local label, stored only in your browser.

### Changed

- A fresh connection always lands on Home; the disconnected state still leads
  with *Set up a new device*.
- **Plain language on Home** — the technical readout (masters, clients, slots)
  now lives only in Advanced. Home labels the signer's address ("safe to share")
  and describes the management key in everyday terms, so it reads for a newcomer
  while Advanced keeps the full vocabulary and every tool.

### Tests

- New pure-logic units (`client-presets`, `connect-flow`, device-label helpers),
  component tests for the connect-an-app flow and Home, and an E2E seam that
  exercises the connected Home, the Advanced cockpit, and mobile no-overflow —
  all without a relay or hardware. 181 unit + 13 E2E, green.

## 0.2.1 — 2026-06-21

### Fixed

- **Serial port "in use" lock.** A flash or USB connect left the Web Serial port
  open — and the ESP32-S3's native USB re-enumerates when esptool resets the
  chip, orphaning the handle — so the next attempt failed with "port in use"
  until the device was physically unplugged. Sapwood now closes any open granted
  port before opening a new one (after the port picker, so the click's user
  gesture is preserved), on both the flasher and the admin USB connect.

## 0.2.0 — 2026-06-21

A near-complete rework toward a "world-class" setup experience: a focused flasher,
a mobile-first admin console, privacy by default, and its own deployment.

### Added

- **Guided flasher** at `#/flash` — a focused, desktop Web Serial flow (welcome →
  board → Wi-Fi → review → flash → "your signer is live"), separate from the admin
  console. Relays and full-erase tucked under *Advanced*.
- **Mobile-first admin** — responsive shell with a bottom-docked tab bar (44px+
  touch targets); zero horizontal overflow at phone widths. The disconnected state
  leads with a prominent **Set up a new device** action.
- **Manage from your phone** — once a device is set up, the admin shows a QR that
  encodes the operator key, device address, and relays; scanning it on a phone
  auto-connects, with nothing to type.
- **Own domain** — served at [sapwood.forgesworn.dev](https://sapwood.forgesworn.dev/)
  (Caddy on the Hetzner box, auto-TLS) alongside GitHub Pages.
- **Tests + CI** — an injectable flasher backend with a full regression net
  (unit + Playwright E2E), gating every PR.

### Changed

- Plain-language copy throughout the connect flow (e.g. "your device's address"
  instead of raw "npub").
- Self-hosted JetBrains Mono — **no more third-party font request** (was leaking
  the visitor's IP to Google Fonts).

### Security

- Build-time **Content-Security-Policy** locking resource loads to our own origin;
  a test fails the build if any third-party request is reintroduced.
- The flasher and admin make no analytics/telemetry calls and store nothing about
  the user. The phone-handoff secret rides only in the URL fragment (never sent to
  a server) and is stripped from the URL on import.

### Fixed

- Flasher: request the serial port before fetching firmware, so Chrome no longer
  rejects it with "Must be handling a user gesture".
- Admin: don't mistake a static host's SPA fallback for a bridge API and choke
  parsing HTML as JSON.

## 0.1.0

Initial web management UI for the Heartwood ESP32 signing device (Web Serial +
bridge HTTP): view masters, manage TOFU clients, OTA firmware, logs, factory reset.
