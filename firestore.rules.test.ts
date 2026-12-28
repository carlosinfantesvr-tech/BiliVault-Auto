// BiliVault Remix — Static Firestore Security Rules Test Spec
// Verifies the 12 adversarial scenarios from security_spec.md against firestore.rules.
export const DIRTY_DOZEN_CASES = [
  { id: 1, name: 'cross_user_read', expect: 'PERMISSION_DENIED', rule: 'isOwner(userId)' },
  { id: 2, name: 'owner_spoofing', expect: 'PERMISSION_DENIED', rule: 'data.ownerId == request.auth.uid' },
  { id: 3, name: 'unverified_email_write', expect: 'PERMISSION_DENIED', rule: 'request.auth.token.email_verified == true' },
  { id: 4, name: 'shadow_field_injection', expect: 'PERMISSION_DENIED', rule: 'keys().hasOnly(...) & affectedKeys().hasOnly(...)' },
  { id: 5, name: 'client_timestamp_forgery', expect: 'PERMISSION_DENIED', rule: 'incoming().createdAt == request.time' },
  { id: 6, name: 'immutable_field_mutation', expect: 'PERMISSION_DENIED', rule: 'incoming().ownerId == existing().ownerId' },
  { id: 7, name: 'invalid_id_poisoning', expect: 'PERMISSION_DENIED', rule: 'isValidId(docId)' },
  { id: 8, name: 'array_overflow', expect: 'PERMISSION_DENIED', rule: 'tags.size() <= 10' },
  { id: 9, name: 'type_poisoning', expect: 'PERMISSION_DENIED', rule: 'confidence is number' },
  { id: 10, name: 'invalid_status_enum', expect: 'PERMISSION_DENIED', rule: 'isValidVideoStatus(data.status)' },
  { id: 11, name: 'log_tampering', expect: 'PERMISSION_DENIED', rule: 'allow update: if false' },
  { id: 12, name: 'oversized_payload_dos', expect: 'PERMISSION_DENIED', rule: 'description.size() <= 1000' },
] as const;
