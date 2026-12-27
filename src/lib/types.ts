// Shared types for the Sapwood management UI.
// These mirror the Heartwood ESP32 data model.

/** Persona consent for one authenticated device credential. */
export interface ClientApproval {
  client_pubkey: string
  approved_identities: string[]
  legacy_identity_tags: string[]
}

/** A request that heartwoodd's software signer holds until the owner answers
 *  (matches `list_approvals` in heartwoodd/src/backend/soft.rs). */
export interface PendingApproval {
  id: string
  /** `connect` when a new device asks to join a pairing already in use. */
  method: string
  event_kind: number | null
  content_preview: string
  /** Empty when the request came from an app that is not paired. */
  slot_label: string
  master_slot: number
  age_secs: number
  /** Not sent by a heartwoodd built before 27 December 2026. */
  client_pubkey?: string
  /** Approving this device removes the oldest one on its pairing. */
  replaces_oldest?: boolean
}

/** A named connection slot (matches common/src/policy.rs::ConnectSlot). */
export interface ConnectSlot {
  slot_index: number
  label: string
  // secret is redacted in list responses (empty string)
  secret: string
  current_pubkey: string | null
  authorized_pubkeys?: string[]
  allowed_methods: string[]
  allowed_kinds: number[]
  auto_approve: boolean
  signing_approved: boolean
  /** New exact-policy slots deny requests outside their method/kind ceiling. */
  strict_permissions?: boolean
  /** Non-secret SHA-256 commitment to this slot's credential. Relay management
   * binds every index-sensitive request to it so a compacted/reused numeric slot
   * cannot be edited or reissued from a stale phone screen. */
  secret_fingerprint?: string
  /** Identities physically approved for this pairing: 16-hex-char tags
   * concatenated with no separator (raw wire field, USB/backup paths).
   * Absent or empty on older firmware and on slots nothing has approved yet. */
  ids?: string
  /** True once any client key has ever bound to this slot (raw wire field,
   * USB/backup paths). A new holder of the credential clears approved
   * identities even if the previous key has since been removed. */
  wb?: boolean
  /** Read-only: the same approved-identity tags as `ids`, pre-split into an
   * array. Populated on the relay management (`list_clients`) path, which
   * summarises the slot instead of sending its raw wire fields. */
  approved_identities?: string[]
  /** Present only when the signer exposes per-device consent. */
  client_approvals?: ClientApproval[]
  /** Relay/firmware client_summary binding: 64-hex identity currently bound to
   * this slot, or null when nothing is bound. Absent on older firmware. */
  bound_identity?: string | null
  /** Relay/firmware client_summary escalation flag. Absent on older firmware
   * and treated as false. */
  escalate?: boolean
  /** Relay/firmware client_summary petition-on-deny flag. Absent on older
   * firmware and treated as false. */
  petition_on_deny?: boolean
  /** Relay/firmware client_summary audit-child-wrap flag. Absent on older
   * firmware and treated as false. */
  audit_child_wrap?: boolean
  /** Relay/firmware client_summary guardian-notice-wrap flag. Absent on older
   * firmware and treated as false. */
  guardian_notice_wrap?: boolean
}

/** Complete automatic authority sent to Heartwood's versioned management API. */
export interface ExactClientPolicy {
  allowed_methods: string[]
  allowed_kinds: number[]
  auto_approve: boolean
}

/**
 * @deprecated Use ConnectSlot instead. Kept for any remaining serial-mode
 * code that references the old per-client pubkey policy model.
 */
export interface ClientPolicy {
  client_pubkey: string
  label: string
  allowed_methods: string[]
  allowed_kinds: number[]
  auto_approve: boolean
}

/** Public metadata for a provisioned master (matches common/src/types.rs::MasterInfo). */
export interface MasterInfo {
  slot: number
  label: string
  /** Absent on persona entries — they have no wire mode of their own. */
  mode?: number
  /** 0 for a raw identity, 1 for the frozen nsec-tree derivation. Absent on
   * older firmware and persona rows. */
  derivation_version?: number
  npub: string
  /** True for a derived persona entry; `slot` is then the OWNING master's slot,
   *  so persona rows must not be offered where a distinct slot is required. */
  persona?: boolean
  /** Relay sessions only: whether this master is the one the management
   *  session is addressed to. Only the addressed master is manageable;
   *  the others are connectable from the front page. */
  addressed?: boolean
  /** Number of app connections under this master (absent on older firmware
   *  and on persona rows, which share their owner's slot table). */
  apps?: number
  /** Display override for the mode tag (e.g. 'WIFI-STANDALONE' over relay). */
  modeLabel?: string
  /** True while this identity's seed is encrypted at rest and the signer is
   *  waiting for its vault key (PROVISION_LIST rows, firmware with vault
   *  support). Absent/false on plaintext or unlocked identities. */
  locked?: boolean
  /** Bunker URI for this identity (Pi multi-instance mode). */
  bunkerUri?: string
  /** Heartwood instance name (Pi mode, e.g. 'personal', 'forgesworn'). */
  instanceName?: string
}
