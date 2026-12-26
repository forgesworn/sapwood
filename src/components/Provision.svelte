<script lang="ts">
  import { device, serialTransport, refreshMasters, serialDeriveIdentity, relayDeriveIdentity, relayProvisionIdentity, generateIdentity, getFirmwareVersion, whileAwaitingHold } from '../lib/device.svelte.js'
  import { HOLD_MISSED, holdPrompt } from '../lib/button-prompt.js'
  import { FrameType } from '../lib/frame.js'
  import { signerLocked } from '../lib/locked.js'
  import {
    deriveFromMnemonic,
    deriveNamedFromMnemonic,
    deriveNamedFromNsec,
    deriveChild,
    deriveFromNsec,
    useRawNsec,
    decodeNsec,
    buildProvisionFrame,
    nameDeriveError,
    nameReservedWarning,
    zeroize,
    type ProvisionMode,
  } from '../lib/provision.js'
  import { isKeyBackupCandidate, wordsToKey, decryptNcryptsec } from '../lib/restore.js'
  import {
    createNsecRecoveryWords,
    inspectRecoveryWords,
    resolveRecoveryWords,
  } from '../lib/recovery-words.js'
  import { rememberDevice } from '../lib/known-devices.js'
  import { identityKey } from '../lib/identity-key.js'
  import { identityName } from '../lib/identity-names.svelte.js'
  import { nip19 } from 'nostr-tools'
  import PasswordReveal from './PasswordReveal.svelte'
  import { compareVersions } from '../lib/version.js'
  import { storedLastRelays } from '../lib/wizard.js'

  // The just-provisioned wifi device, if any — only set when this device was
  // flashed in wifi mode (lastRelays present); drives the network-reachable note.
  let handoff = $state<{ hex: string; relays: string[] } | null>(null)

  /** Remember a just-provisioned master so it's connectable over the relay later. */
  function rememberProvisioned(npub: string, deviceLabel: string) {
    try {
      const decoded = nip19.decode(npub)
      if (decoded.type !== 'npub') return
      const hex = decoded.data as string
      const saved = storedLastRelays()
      const relays: string[] | null = saved.length ? saved : null
      rememberDevice(hex, relays ?? [], deviceLabel || undefined)
      // Only offer the WiFi handoff for devices flashed in wifi mode.
      handoff = relays ? { hex, relays } : null
    } catch { /* non-fatal */ }
  }

  // 'generate-device' is a local UI-only mode on top of ProvisionMode: no
  // secret is built in the browser at all — the signer generates the key
  // itself (playing its entropy game first), so there is no provision frame.
  type ModeChoice = ProvisionMode | 'generate-device'

  // Over the relay the recommended path is the on-signer derive (no secret in
  // the browser), so it opens on that mode with an empty name. All other modes
  // work remotely too: the secret travels NIP-44 encrypted end-to-end.
  let mode = $state<ModeChoice>(device.mode === 'relay' ? 'named-child' : 'tree-mnemonic')

  // The device-generation option needs USB: the entropy game is played on the
  // signer's own screen and button. If the cable drops while it is selected,
  // fall back to a mode that works over the current transport.
  $effect(() => {
    if (mode === 'generate-device' && device.mode !== 'serial') mode = 'tree-mnemonic'
  })
  let label = $state(device.mode === 'relay' ? '' : 'default')
  let secret = $state('')
  let passphrase = $state('')
  let ncryptPassword = $state('')
  let showPassphrase = $state(false)
  let showSecret = $state(false)
  const isNcryptsec = $derived(secret.trim().startsWith('ncryptsec1'))
  const typedRecovery = $derived(inspectRecoveryWords(secret))

  // Named-identity source. The signer already holds the master's tree root, so
  // by default IT derives the child (frame 0x60 over USB, mgmt derive_identity
  // over the relay — no key material crosses the wire either way). The
  // phrase/nsec path stays for older firmware and off-signer roots.
  let deriveSource = $state<'signer' | 'secret'>('signer')
  let parentSlot = $state(0)
  // Any master can be the parent: over the relay the request is simply
  // addressed to the chosen master's own pubkey.
  const signerParents = $derived(device.masters.filter((m) => !m.persona))
  const canDeriveOnSigner = $derived(
    (device.mode === 'serial' || device.mode === 'relay') && signerParents.length > 0)
  const overRelay = $derived(device.mode === 'relay')
  const onSigner = $derived(mode === 'named-child'
    && deriveSource === 'signer' && canDeriveOnSigner)
  $effect(() => {
    if (canDeriveOnSigner && !signerParents.some((m) => m.slot === parentSlot)) {
      parentSlot = signerParents[0]!.slot
    }
  })

  /** Ask the signer to derive label as a named child of the chosen master. */
  async function handleDeriveOnSigner() {
    status = 'deriving'
    message = ''
    npubPreview = ''
    try {
      label = label.trim()
      let res
      if (device.mode === 'relay') {
        // Address the chosen parent directly: the firmware derives from
        // whichever of its identities the request is addressed to.
        const parent = signerParents.find((m) => m.slot === parentSlot)
        let parentHex: string | undefined
        try {
          const decoded = parent ? nip19.decode(parent.npub) : null
          if (decoded?.type === 'npub') parentHex = decoded.data as string
        } catch { /* fall back to the session's primary identity */ }
        res = await relayDeriveIdentity(label, parentHex)
      } else {
        res = await serialDeriveIdentity(parentSlot, label)
      }
      npubPreview = res.npub
      status = 'done'
      message = res.existing
        ? `“${res.label}” was already on this signer (slot ${res.slot}).`
        : device.mode === 'relay'
          ? `Identity '${res.label}' derived on the signer. It restarts briefly to start serving it; reconnect from the front page in a few seconds.`
          : `Identity '${res.label}' derived on the signer.`
      rememberProvisioned(res.npub, res.label)
    } catch (e) {
      status = 'error'
      message = e instanceof Error ? e.message : 'Derivation failed'
    }
  }

  // Plain-English explanation of each style, including the one thing that trips
  // people up: whether the device keeps your existing npub or gets a new one.
  const MODE_INFO: Record<ModeChoice, { title: string; body: string; address: string; addressKind: 'same' | 'new' }> = {
    'generate-device': {
      title: 'Fresh key — the device generates it',
      body: 'The signer makes a brand-new key itself: nothing is typed into this browser and no secret ever crosses the cable. It first offers a quick button game — your tap timing is mixed into the key’s randomness (hold the button to skip). Typed ForgeSworn recovery words then appear on the signer’s screen: write down the complete sequence.',
      address: 'A new address, generated inside the signer.',
      addressKind: 'new',
    },
    'tree-mnemonic': {
      title: 'Recovery words',
      body: 'ForgeSworn recovery words carry their derivation type and fingerprint, so Sapwood restores them automatically. Bare 12 or 24-word BIP-39 phrases remain available as an explicit legacy import. An optional passphrase can protect a mnemonic tree.',
      address: 'A new address, derived from the phrase.',
      addressKind: 'new',
    },
    'bunker': {
      title: 'Existing nsec — sign as-is',
      body: 'Use an nsec you already have directly. The device signs AS that exact identity: no derivation. Pick this if you want this signer to BE your existing key. Typed recovery words select this mode automatically.',
      address: 'The SAME npub as your nsec.',
      addressKind: 'same',
    },
    'tree-nsec': {
      title: 'Existing nsec — derive a new key',
      body: 'Bring an nsec you already have, but the device derives a brand-new master key from it (a tree root). You get the multi-account tree from a secret you already hold.',
      address: 'A NEW, different address, not your nsec’s npub.',
      addressKind: 'new',
    },
    'named-child': {
      title: 'Named identity from your master (fills a master slot)',
      body: 'Derive a member of your identity tree by name (for example work, social, or a project name). The name picks a branch of the tree: the same master and name always recreate the same identity, here or with the nsec-tree tools. Names are case-sensitive. This fills one of the signer\'s master slots; for a lightweight persona that shares this identity\'s tree, use "Add a persona" on the Identity panel instead.',
      address: 'A new address, derived from your master and the name.',
      addressKind: 'new',
    },
  }
  const modeInfo = $derived(MODE_INFO[mode])
  let status = $state<'idle' | 'deriving' | 'confirming' | 'sending' | 'done' | 'error'>('idle')
  let message = $state('')
  let npubPreview = $state('')

  /** Decode an nsec1… or password-protected ncryptsec1… input to key bytes. */
  function nsecOrNcryptBytes(trimmed: string): Uint8Array {
    if (trimmed.startsWith('ncryptsec1')) {
      if (!ncryptPassword.trim()) throw new Error('Enter the password for this encrypted key.')
      return decryptNcryptsec(trimmed, ncryptPassword)
    }
    return decodeNsec(trimmed)
  }

  async function handleDerive() {
    status = 'deriving'
    message = ''
    npubPreview = ''

    try {
      let result
      if (typedRecovery && mode !== 'named-child') {
        const recovered = await resolveRecoveryWords(
          secret,
          typedRecovery.passphraseRequired ? passphrase : '',
        )
        result = recovered.result
        mode = recovered.mode
      } else if (mode === 'tree-mnemonic') {
        result = await deriveFromMnemonic(secret, passphrase)
      } else if (mode === 'named-child') {
        // The label IS the derivation name: one field, one concept. Trim it so
        // the name that derives the key is exactly the label sent to the device.
        label = label.trim()
        const trimmedSecret = secret.trim()
        if (typedRecovery) {
          const recovered = await resolveRecoveryWords(
            secret,
            typedRecovery.passphraseRequired ? passphrase : '',
          )
          try {
            result = recovered.mode === 'bunker'
              ? deriveNamedFromNsec(recovered.result.secret, label)
              : deriveChild(recovered.result.secret, label)
          } finally {
            zeroize(recovered.result.secret)
          }
        } else if (trimmedSecret.startsWith('nsec1') || trimmedSecret.startsWith('ncryptsec1')) {
          // Master made from an nsec (sign-as-is or tree): same root nsec-tree
          // fromNsec() builds, so the named child matches the CLI's. Words are
          // Bare legacy words are still ambiguous here; typed ForgeSworn words
          // have already taken the branch above and carry their own meaning.
          const nsecBytes = nsecOrNcryptBytes(trimmedSecret)
          try {
            result = deriveNamedFromNsec(nsecBytes, label)
          } finally {
            zeroize(nsecBytes)
          }
        } else {
          result = await deriveNamedFromMnemonic(secret, passphrase, label)
        }
      } else {
        // An nsec, an ncryptsec, or the 24 backup words Sapwood writes out.
        const trimmedSecret = secret.trim()
        const nsecBytes = trimmedSecret.startsWith('ncryptsec1')
          ? nsecOrNcryptBytes(trimmedSecret)
          : isKeyBackupCandidate(secret) ? wordsToKey(secret) : decodeNsec(secret)
        try {
          result = mode === 'tree-nsec' ? deriveFromNsec(nsecBytes) : useRawNsec(nsecBytes)
        } finally {
          zeroize(nsecBytes)
        }
      }

      npubPreview = result.npub
      status = 'confirming'
      message = `Derived pubkey: ${result.npub}`

      // Store the secret temporarily for the send step.
      // It gets zeroized after sending or on cancel.
      pendingSecret = result.secret
    } catch (e) {
      status = 'error'
      message = e instanceof Error ? e.message : 'Derivation failed'
    }
  }

  /** Payload strength for on-device generation; the typed header adds 7 words. */
  let genWords = $state<12 | 24>(12)
  const generatedRecoveryWords = $derived(genWords === 12 ? 19 : 31)

  /** Ask the signer to generate a fresh master itself (entropy game first). */
  async function handleGenerateOnDevice() {
    status = 'sending'
    message = ''
    npubPreview = ''
    try {
      const firmware = await getFirmwareVersion()
      const comparison = compareVersions(firmware?.version ?? '', '0.18.0-alpha.1')
      if (comparison === null || comparison < 0) {
        throw new Error('Typed recovery generation needs the untested Heartwood 0.18.0 alpha or newer. Use a test signer and update it first.')
      }
      label = label.trim() || 'default'
      const npub = await generateIdentity(label, genWords)
      npubPreview = npub
      status = 'done'
      message = `Identity '${label}' generated on the signer. Its typed recovery words are on the screen — write down the complete sequence and confirm there.`
      rememberProvisioned(npub, label)
    } catch (e) {
      status = 'error'
      message = e instanceof Error ? e.message : 'Generation failed'
    }
  }

  let pendingSecret: Uint8Array | null = null

  // Optional typed backup of a pasted nsec, offered while confirming.
  let backupWords = $state('')
  let showBackup = $state(false)

  /** Write the entered nsec/ncryptsec as typed recovery words when asked. */
  function toggleBackupWords() {
    if (!showBackup && !backupWords) {
      try {
        const bytes = nsecOrNcryptBytes(secret.trim())
        try { backupWords = createNsecRecoveryWords(bytes, mode === 'tree-nsec') } finally { zeroize(bytes) }
      } catch { return }
    }
    showBackup = !showBackup
  }

  async function handleSend() {
    if (!pendingSecret) return
    // generate-device never reaches the send step (no browser-built secret),
    // so mode is a true ProvisionMode here — assert once for the type system.
    if (mode === 'generate-device') return
    const provisionMode: ProvisionMode = mode

    status = 'sending'
    message = 'Sending to device...'

    try {
      if (device.mode === 'relay') {
        // The secret travels NIP-44 encrypted end-to-end to the signer; the
        // signer restarts shortly after storing to serve the new identity.
        const res = await relayProvisionIdentity(pendingSecret, label, provisionMode)
        status = 'done'
        message = res.existing
          ? `“${res.label}” was already on this signer (slot ${res.slot}).`
          : `Identity '${res.label}' added to the signer. It restarts briefly to start serving it; reconnect from the front page in a few seconds.`
        rememberProvisioned(res.npub, res.label)
      } else {
        const frame = buildProvisionFrame(pendingSecret, label, provisionMode)
        const resp = await whileAwaitingHold(holdPrompt('Add identity?'), () => serialTransport.sendAndReceive(
          frame,
          [FrameType.ACK, FrameType.NACK],
          45_000, // longer than the signer keeps the card up (30 s)
        ))

        if (resp.type === FrameType.ACK) {
          status = 'done'
          message = `Identity '${label}' added to the signer.`
          // Remember this device so it can be managed over the relay once it
          // boots into wifi-standalone mode (Connect WiFi in the top bar).
          rememberProvisioned(npubPreview, label)
          await refreshMasters()
        } else {
          status = 'error'
          message = /^denied$/i.test(new TextDecoder().decode(resp.payload).trim())
            ? HOLD_MISSED
            : 'Device rejected the provision (CRC error or NVS write failure).'
        }
      }
    } catch (e) {
      status = 'error'
      message = e instanceof Error ? e.message : 'Provision failed'
    } finally {
      zeroize(pendingSecret!)
      pendingSecret = null
      secret = ''
      passphrase = ''
      ncryptPassword = ''
      backupWords = ''
      showBackup = false
    }
  }

  function handleCancel() {
    if (pendingSecret) {
      zeroize(pendingSecret)
      pendingSecret = null
    }
    status = 'idle'
    message = ''
    npubPreview = ''
    secret = ''
    passphrase = ''
    ncryptPassword = ''
    backupWords = ''
    showBackup = false
    handoff = null
  }
</script>

<div class="provision">
  {#if status === 'done'}
    <!-- Checked before the USB guard: the device may have already rebooted into
         wifi mode (USB dropped), but the operator still needs this result + handoff. -->
    <p class="success-text">{message}</p>
    {#if npubPreview}
      <div class="field provisioned-npub">
        <span class="field-label">Device identity</span>
        <div class="uri-box"><code class="mono">{npubPreview}</code></div>
      </div>
    {/if}
    {#if handoff}
      <!-- No "hop to WiFi" ceremony: current firmware answers the cable in every
           mode, and the front page's one-tap connect now remembers this signer. -->
      <p class="hint handoff-hint">
        This signer is on your network. Keep managing it here over the cable, or from any
        browser via <strong>Connect to “{label}”</strong> on the front page.
      </p>
    {/if}
    {#if mode === 'named-child'}
      <p class="hint">
        To connect an app to this identity, open <strong>Apps</strong>, pick “{label}” in the
        identity selector, and create the connection there.
      </p>
    {/if}
    <button class="btn btn-secondary" onclick={handleCancel}>Add another</button>
  {:else if signerLocked(device)}
    <p class="hint">The signer is locked. Unlock it on Home first.</p>
  {:else if device.mode !== 'serial' && device.mode !== 'relay'}
    <div class="card card--warn usb-gate">
      <p class="usb-gate-lead">🔌 Plug in a USB cable to set up this device.</p>
      <p class="usb-gate-why">
        Setting up creates the device's <strong>master key</strong>: the one secret that
        every identity on it is built from. Think of it as the master key to a whole building:
        if it ever gets out, every door is open and you can't change the locks.
      </p>
      <p class="usb-gate-why">
        Because it matters that much, the default is to hand it over down a <strong>cable you can
        see and hold</strong>, never over WiFi or the internet, where it would pass through
        routers and computers you don't control. If this signer is already set up and you reach
        it over WiFi, a key you add travels encrypted end-to-end (NIP-44) to the signer itself —
        relays see only ciphertext — but the cable is the recommended path for this step.
        Everything else (adding apps, approving, revoking) <em>can</em> be done over WiFi.
      </p>
      <p class="usb-gate-todo">→ Connect the device to this computer with a USB cable, then come back to this tab.</p>
    </div>
  {:else if status === 'confirming'}
    <div class="confirm">
      <p class="info">
        {#if mode === 'bunker'}
          This should be the <strong>same npub</strong> as the nsec you entered, so check it matches before sending:
        {:else}
          This is the <strong>new address</strong> your signer will have, so check it before sending:
        {/if}
      </p>
      <div class="uri-box confirm-npub"><code class="mono">{npubPreview}</code></div>
      {#if (mode === 'bunker' || mode === 'tree-nsec') && !isKeyBackupCandidate(secret) && !typedRecovery
        && (secret.trim().startsWith('nsec1') || secret.trim().startsWith('ncryptsec1'))}
        <div class="backup">
          <button class="backup-toggle" onclick={toggleBackupWords}>
            {showBackup ? 'Hide the recovery words' : 'Make typed recovery words first'}
          </button>
          {#if showBackup}
            <p class="backup-note">
              These words contain the nsec, its recovery type, and a public fingerprint. They are
              unencrypted: anyone who has them controls the identity. Paste the complete sequence
              to restore the same derivation automatically. See
              <a href="https://github.com/forgesworn/sapwood/blob/main/docs/backup-and-restore.md"
                target="_blank" rel="noopener">the backup and restore guide</a>.
            </p>
            <ol class="backup-words">
              {#each backupWords.split(' ') as word}
                <li>{word}</li>
              {/each}
            </ol>
          {/if}
        </div>
      {/if}
      <div class="actions">
        <button class="btn btn-primary" onclick={handleSend}>Send to device</button>
        <button class="btn-ghost" onclick={handleCancel}>Cancel</button>
      </div>
    </div>
  {:else}
    <div class="form">
      <label class="field">
        <span class="field-label">How do you want to set up this signer?</span>
        <select
          class="field-input"
          bind:value={mode}
          disabled={status === 'deriving' || status === 'sending'}
          onchange={() => { if (mode === 'named-child' && label === 'default') label = '' }}
        >
          {#if device.mode === 'serial'}
            <option value="generate-device">Fresh key: the device generates it (plays the entropy game)</option>
          {/if}
          <option value="tree-mnemonic">Recovery words (typed, or legacy BIP-39)</option>
          <option value="named-child">Name: derive a named identity from your master</option>
          <option value="bunker">Existing nsec: sign as-is (keeps your npub)</option>
          <option value="tree-nsec">Existing nsec: derive a new key (new npub)</option>
        </select>
        {#if overRelay}
          <span class="hint-sm name-hint">Over WiFi, deriving by name needs no secret at all: the signer already holds your master. The other styles send the secret to the signer encrypted end-to-end (NIP-44); relays only ever carry ciphertext.</span>
        {/if}
      </label>

      <div class="mode-info" class:same={modeInfo.addressKind === 'same'}>
        <p class="mode-info-body">{modeInfo.body}</p>
        <p class="mode-info-addr">
          <span class="addr-chip">{modeInfo.addressKind === 'same' ? 'Same npub' : 'New npub'}</span>
          {modeInfo.address}
        </p>
      </div>

      <!-- Household framing: a signer that already holds an identity is often
           gaining a second adult, and the right shape for that is a fresh tree
           in its own slot, never a named child of someone else's words. -->
      {#if signerParents.length > 0}
        <details class="adult-note">
          <summary>Adding another adult to this signer?</summary>
          {#if mode === 'named-child'}
            <p>
              A named identity is a branch of the selected master's own tree: it is recreated
              from that master's recovery words, so it belongs to the same person. For another
              adult in the household, choose <strong>Fresh key</strong> or their own
              <strong>recovery phrase</strong> instead, so they get a tree of their own.
            </p>
          {:else}
            <p>
              This is the right way to do it. Each adult lives in their own slot with their own
              recovery words: a separate tree, cryptographically unlinked from the others.
              They can take those words to their own signer later and keep every identity,
              and removing their slot never touches anyone else's keys.
            </p>
            <p>
              One honest limit: a family's child identities derive from the guardian's words
              alone. Another adult's words cannot recover the children; their day-to-day access
              comes from app pairings with their own permissions, not from their tree.
            </p>
          {/if}
        </details>
      {/if}

      {#if mode === 'named-child' && canDeriveOnSigner}
        <div class="source-toggle" role="radiogroup" aria-label="Where to derive">
          <button
            class="source-opt"
            class:on={deriveSource === 'signer'}
            onclick={() => (deriveSource = 'signer')}
            disabled={status === 'deriving'}
          >
            <span class="source-title">On this signer</span>
            <span class="source-desc">The signer holds the master, so it derives the child itself. No secret is entered.</span>
          </button>
          <button
            class="source-opt"
            class:on={deriveSource === 'secret'}
            onclick={() => (deriveSource = 'secret')}
            disabled={status === 'deriving'}
          >
            <span class="source-title">From a phrase or nsec</span>
            <span class="source-desc">Derive in the browser from the master secret, then send the child to the signer.</span>
          </button>
        </div>
      {/if}

      {#if onSigner && signerParents.length > 1}
        <label class="field">
          <span class="field-label">Derive from</span>
          <select class="field-input" bind:value={parentSlot} disabled={status === 'deriving'}>
            {#each signerParents as parent (identityKey(parent))}
              <option value={parent.slot}>{identityName(parent) || `slot ${parent.slot}`}</option>
            {/each}
          </select>
        </label>
      {/if}

      <label class="field">
        <span class="field-label">{mode === 'named-child' ? 'Name' : 'Label'}</span>
        <input
          class="field-input"
          type="text"
          bind:value={label}
          placeholder={mode === 'named-child' ? 'e.g. work, social, pallasite' : 'default'}
          maxlength="32"
          disabled={status === 'deriving' || status === 'sending'}
        />
        {#if mode === 'named-child'}
          <span class="hint-sm name-hint">The name selects the derived key. Write it down with your master's backup: both are needed to recreate this identity.</span>
          {#if nameReservedWarning(label)}
            <span class="hint-sm reserved-warning">{nameReservedWarning(label)}</span>
          {/if}
        {/if}
      </label>

      <!-- Secret inputs. NONE render for an on-signer derive: the whole point
           is that the browser never sees a secret, so only the Name applies. -->
      {#if (mode === 'tree-mnemonic' || mode === 'named-child') && !onSigner}
        <label class="field">
          <span class="field-label">{mode === 'named-child' ? 'Recovery words, nsec or ncryptsec' : 'Recovery words'}</span>
          <textarea
            class="field-input"
            bind:value={secret}
            placeholder={mode === 'named-child' ? 'Complete recovery words, nsec1… or ncryptsec1…' : 'Complete recovery words'}
            rows="3"
            disabled={status === 'deriving' || status === 'sending'}
            autocomplete="off"
            spellcheck="false"
          ></textarea>
        </label>
        {#if isNcryptsec}
          <label class="field">
            <span class="field-label">Password for the encrypted key</span>
            <div class="pw-wrap">
              <input type={showPassphrase ? 'text' : 'password'} class="field-input" bind:value={ncryptPassword} placeholder="ncryptsec password" disabled={status === 'deriving' || status === 'sending'} autocomplete="off" />
              <PasswordReveal bind:shown={showPassphrase} disabled={status === 'deriving' || status === 'sending'} />
            </div>
          </label>
        {:else if !typedRecovery || typedRecovery.kind === 'nsec-tree-mnemonic-v1'}
          <label class="field">
            <span class="field-label">{mode === 'named-child' ? 'Passphrase (phrase input only)' : 'Passphrase'}</span>
            <div class="pw-wrap">
              <input type={showPassphrase ? 'text' : 'password'} class="field-input" bind:value={passphrase} placeholder="Optional" disabled={status === 'deriving' || status === 'sending'} />
              <PasswordReveal bind:shown={showPassphrase} disabled={status === 'deriving' || status === 'sending'} />
            </div>
          </label>
        {/if}
      {:else if mode === 'bunker' || mode === 'tree-nsec'}
        <label class="field">
          <span class="field-label">{mode === 'tree-nsec' ? 'nsec (tree derivation)' : 'nsec (raw, no derivation)'}</span>
          <div class="pw-wrap">
            <input
              type={showSecret ? 'text' : 'password'}
              class="field-input"
              bind:value={secret}
              placeholder="nsec1…, ncryptsec1… or complete recovery words"
              disabled={status === 'deriving' || status === 'sending'}
              autocomplete="off"
            />
            <PasswordReveal bind:shown={showSecret} disabled={status === 'deriving' || status === 'sending'} />
          </div>
        </label>
        {#if isNcryptsec}
          <label class="field">
            <span class="field-label">Password for the encrypted key</span>
            <div class="pw-wrap">
              <input type={showPassphrase ? 'text' : 'password'} class="field-input" bind:value={ncryptPassword} placeholder="ncryptsec password" disabled={status === 'deriving' || status === 'sending'} autocomplete="off" />
              <PasswordReveal bind:shown={showPassphrase} disabled={status === 'deriving' || status === 'sending'} />
            </div>
          </label>
        {/if}
      {/if}

      {#if mode === 'generate-device'}
        <div class="source-toggle" role="radiogroup" aria-label="Recovery phrase length">
          <button
            class="source-opt"
            class:on={genWords === 12}
            onclick={() => (genWords = 12)}
            disabled={status === 'sending'}
          >
            <span class="source-title">19 typed words — 128-bit payload</span>
            <span class="source-desc">Standard strength, quicker to write down.</span>
          </button>
          <button
            class="source-opt"
            class:on={genWords === 24}
            onclick={() => (genWords = 24)}
            disabled={status === 'sending'}
          >
            <span class="source-title">31 typed words — 256-bit payload</span>
            <span class="source-desc">Maximum strength, twice as much to copy by hand.</span>
          </button>
        </div>

        {#if status === 'sending'}
          <!-- The OLED is small, so the full instructions live here while the
               device shows just the essentials. -->
          <div class="game-guide">
            <p class="game-guide-title">On the signer's screen now:</p>
            <ol class="game-steps">
              <li><strong>Entropy game.</strong> Blocks roll towards you — <strong>tap the
                button to jump</strong> them. Your tap timing is mixed into the key's
                randomness; play ~a minute. <strong>Hold the button</strong> at any point to
                skip and use the chip's generator alone.</li>
              <li><strong>Working…</strong> — the key is created inside the signer.</li>
              <li><strong>Write down all {generatedRecoveryWords} words</strong>, one per screen: tap for the
                next, hold on the final screen to confirm. This is the only time they appear.</li>
            </ol>
          </div>
        {/if}
        <button
          class="btn btn-primary derive"
          disabled={!device.connected || device.mode !== 'serial' || status === 'sending'}
          onclick={handleGenerateOnDevice}
        >
          {status === 'sending' ? 'Creating on device…' : 'Create it on the device →'}
        </button>
      {:else if onSigner}
        <button
          class="btn btn-primary derive"
          disabled={!device.connected || (device.mode !== 'serial' && device.mode !== 'relay')
            || status === 'deriving' || nameDeriveError(label) !== null}
          onclick={handleDeriveOnSigner}
        >
          {status === 'deriving' ? 'Deriving on signer...' : 'Derive on signer'}
        </button>
      {:else}
        <button
          class="btn btn-primary derive"
          disabled={!device.connected || (device.mode !== 'serial' && device.mode !== 'relay')
            || status === 'deriving' || !secret.trim()
            || (mode === 'named-child' && nameDeriveError(label) !== null)}
          onclick={handleDerive}
        >
          {status === 'deriving' ? 'Deriving...' : 'Derive and Preview'}
        </button>
      {/if}
    </div>

    {#if status === 'error'}
      <p class="error-text">{message}</p>
    {/if}
  {/if}

  <p class="security-note">
    {#if mode === 'generate-device'}
      The key is generated inside the signer — your game timing mixed with its hardware RNG — and never leaves it. This browser only ever learns the public npub.
    {:else if onSigner}
      The identity is derived inside the signer from the master it already holds. No secret enters or leaves this browser.
    {:else if overRelay}
      The secret is derived in your browser and sent to the signer encrypted end-to-end (NIP-44). Relays and every network hop only ever carry ciphertext; nothing is stored or logged.
    {:else}
      The secret is derived in your browser and sent directly to the device over USB. It is never stored, never logged, and never sent over the network.
    {/if}
  </p>
</div>

<style>
  .form { display: flex; flex-direction: column; gap: 0.75rem; }
  .derive { align-self: flex-start; margin-top: 0.25rem; }

  /* Full game instructions while the device runs (its OLED is too small) */
  .game-guide {
    background: #0a0f14; border: 1px solid var(--border); border-radius: 6px;
    padding: 0.7rem 0.8rem;
  }
  .game-guide-title { margin: 0 0 0.4rem; font-weight: 600; color: var(--green); font-size: 0.85rem; }
  .game-steps { margin: 0; padding-left: 1.2rem; }
  .game-steps li { font-size: 0.82rem; color: var(--text-dim); line-height: 1.5; margin-bottom: 0.45rem; }
  .game-steps strong { color: var(--text); }

  .confirm { margin: 1rem 0; }
  .confirm-npub { margin: 0.5rem 0; }
  .actions { display: flex; gap: 0.5rem; align-items: center; margin-top: 0.75rem; }

  /* Optional 24-word backup of the entered nsec, while confirming */
  .backup { margin: 0.75rem 0 0; }
  .backup-toggle {
    background: none; border: none; padding: 0; cursor: pointer;
    font-family: inherit; font-size: 0.78rem; color: var(--green-dim); text-decoration: underline;
  }
  .backup-toggle:hover { color: var(--green); }
  .backup-note { font-size: 0.75rem; color: var(--text-dim); line-height: 1.5; margin: 0.5rem 0 0; }
  .backup-note a { color: var(--green); }
  .backup-words {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.2rem 1.4rem;
    margin: 0.6rem 0 0; padding: 0.7rem 0.9rem 0.7rem 2.2rem;
    background: #08120e; border: 1px solid var(--green-dim); border-radius: 6px;
    font-size: 0.82rem; color: var(--text);
  }
  @media (max-width: 640px) {
    .backup-words { grid-template-columns: repeat(2, 1fr); }
  }

  .info { font-size: 0.8rem; color: var(--text-dim); margin: 0; }
  .info strong { color: var(--text); }

  .name-hint { display: block; margin-top: 0.35rem; }
  .reserved-warning { display: block; margin-top: 0.35rem; color: var(--amber); }

  /* Second-adult household framing, folded away for the common single-person case */
  .adult-note {
    border: 1px solid #243; border-radius: 4px; background: #08120e;
    padding: 0.5rem 0.8rem; margin: -0.25rem 0 0.25rem;
  }
  .adult-note summary {
    cursor: pointer; font-size: 0.78rem; color: var(--green-dim); font-weight: 600;
  }
  .adult-note summary:hover { color: var(--green); }
  .adult-note p { font-size: 0.78rem; color: var(--text-dim); line-height: 1.5; margin: 0.5rem 0 0; }
  .adult-note strong { color: var(--text); }

  /* Where a named identity derives: on the signer (default) or in the browser */
  .source-toggle { display: flex; flex-direction: column; gap: 0.5rem; }
  .source-opt {
    display: flex; flex-direction: column; gap: 0.2rem; text-align: left;
    background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
    padding: 0.7rem 0.9rem; cursor: pointer; font-family: inherit;
    transition: border-color 0.12s, background 0.12s;
  }
  .source-opt:hover { border-color: #444; }
  .source-opt.on { border-color: var(--green-dim); background: #08130d; }
  .source-title { font-size: 0.88rem; font-weight: 600; color: #fff; }
  .source-opt.on .source-title { color: var(--green); }
  .source-desc { font-size: 0.76rem; color: var(--text-dim); line-height: 1.45; }
  @media (max-width: 640px) {
    .source-toggle { flex-direction: column; }
  }

  .mode-info {
    border: 1px solid #243; border-left: 3px solid #4a9; border-radius: 4px;
    padding: 0.6rem 0.8rem; background: #08120e; margin: -0.25rem 0 0.25rem;
  }
  .mode-info.same { border-left-color: var(--green); }
  .mode-info-body { font-size: 0.78rem; color: var(--text-dim); line-height: 1.5; margin: 0 0 0.5rem; }
  .mode-info-addr { font-size: 0.78rem; color: var(--text-dim); margin: 0; display: flex; align-items: center; gap: 0.45rem; }
  .addr-chip {
    font-size: 0.62rem; letter-spacing: 0.06em; text-transform: uppercase; font-weight: 600;
    color: #cba24a; border: 1px solid #5a4a20; border-radius: 3px; padding: 0.1rem 0.4rem; flex-shrink: 0;
  }
  .mode-info.same .addr-chip { color: var(--green); border-color: var(--green-dim); }

  .usb-gate-lead { font-size: 0.9rem; color: var(--amber); font-weight: 600; margin: 0 0 0.7rem; }
  .usb-gate-why { font-size: 0.8rem; color: var(--text-dim); line-height: 1.55; margin: 0 0 0.6rem; }
  .usb-gate-why strong { color: var(--amber); font-weight: 600; }
  .usb-gate-why em { color: var(--green-dim); font-style: normal; }
  .usb-gate-todo { font-size: 0.8rem; color: var(--green-dim); line-height: 1.45; margin: 0.4rem 0 0; }

  .security-note { font-size: 0.7rem; color: var(--text-muted); margin-top: 1.5rem; border-top: 1px solid var(--border); padding-top: 0.75rem; }

  .provisioned-npub { margin: 0.75rem 0; }
  .handoff-hint { margin: 0.75rem 0 1rem; font-size: 0.82rem; }
</style>
