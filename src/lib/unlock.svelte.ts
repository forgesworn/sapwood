// Unlocking a locked signer, from the banner on Home and the Device page.
//
// Each boot PIN sent uses a try, and the fifth wrong one erases the signer. So
// what is in progress, and how it ended, live here and not in the banner: a
// change of view mounts a new one, and that must not offer the field again
// while a PIN is being checked.

import { device, forgetBridgeAuth, refreshMasters, serialTransport } from './device.svelte.js'
import { serialPinUnlock, serialVaultLockedSlots, vaultUnlockTimeoutMs } from './vault.js'

export const unlocking = $state({
  busy: false,
  status: null as string | null,
  /** The connection `status` is about. */
  generation: 0,
})

/** Put a line under the banner's controls, or clear it. */
export function noteUnlock(text: string | null): void {
  unlocking.status = text
  unlocking.generation = device.connectionGeneration
}

/** Say how the PIN went. The banner goes with the cable, and then the connect screen has to say it. */
function say(text: string): void {
  if (device.connected) noteUnlock(text)
  else device.error = text
}

/** Send the boot PIN over the cable, once. */
export async function unlockWithPin(pin: string): Promise<void> {
  if (unlocking.busy) return
  unlocking.busy = true
  noteUnlock(null)
  device.error = null // it offers to reconnect, which would cut the check short
  try {
    // A vault key can be sent blind. A PIN cannot: it would use a try.
    const sealed = await serialVaultLockedSlots(serialTransport).catch(() => null)
    if (sealed === null) {
      say('The signer did not answer, so the PIN was not sent and no try was used. Try again.')
      return
    }
    if (sealed === 0) {
      say('The signer is already unlocked.')
    } else {
      const seconds = Math.round(vaultUnlockTimeoutMs(sealed) / 1000)
      device.awaitingButton = `Checking the PIN, which can take up to ${seconds} seconds. Do not unplug the signer, disconnect or close this page until it answers: on the last try, that can erase it even if the PIN is right.`
      await serialPinUnlock(serialTransport, pin, sealed)
      // The signer may take half a minute more to list its identities, so do
      // not wait for that to forget the session that ended with the lock.
      forgetBridgeAuth()
      say('Unlocked. The signer is resuming normally.')
    }
    await refreshMasters()
  } catch (e) {
    say(e instanceof Error ? e.message : 'Unlock failed.')
  } finally {
    device.awaitingButton = null
    unlocking.busy = false
  }
}
