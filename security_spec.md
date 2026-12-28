# BiliVault Remix — Firestore Security Specification

## 1. Data Invariants
1. Every document inside `/users/{userId}/**` belongs exclusively to the verified authenticated user matching `userId == request.auth.uid` and `ownerId == request.auth.uid`.
2. Unauthenticated or unverified email callers are denied read and write access to all collections.
3. No document may contain unexpected shadow fields outside the explicit allowlist in `firebase-blueprint.json`.
4. All string fields enforce explicit `.size()` limits; `tags` is strictly bounded to at most 10 string elements.
5. `ownerId` and `createdAt` are immutable after document creation. `createdAt == request.time` on creation and `updatedAt == request.time` on create/update.
6. All single-document path IDs match `^[a-zA-Z0-9_\-]+$` with maximum length 128.
7. Every `allow list` query enforces `isOwner(userId) && resource.data.ownerId == request.auth.uid`.
8. Once a video reaches `VERIFIED`, its `driveFileId` cannot be overwritten via a partial metadata edit.
9. Logs are append-only (`create` and `delete` by owner; no mutation via `update`).

## 2. The "Dirty Dozen" Payloads
1. **Cross-user read**: Authenticated User B attempts `GET /users/userA/videos/v1` -> `PERMISSION_DENIED`.
2. **Owner spoofing**: User A attempts `CREATE /users/userA/videos/v1` with `ownerId: "userB"` -> `PERMISSION_DENIED`.
3. **Unverified email write**: Token with `email_verified: false` attempts `CREATE /users/userA/sources/s1` -> `PERMISSION_DENIED`.
4. **Shadow field injection**: User A attempts `UPDATE /users/userA/videos/v1` adding `isAdmin: true` -> `PERMISSION_DENIED`.
5. **Client timestamp forgery**: User A attempts `CREATE /users/userA/logs/l1` with `createdAt: Timestamp(2020-01-01)` -> `PERMISSION_DENIED`.
6. **Immutable field mutation**: User A attempts `UPDATE /users/userA/videos/v1` changing `ownerId` or `createdAt` -> `PERMISSION_DENIED`.
7. **Invalid ID poisoning**: User A attempts `CREATE /users/userA/videos/${'a'.repeat(200)}` -> `PERMISSION_DENIED`.
8. **Array overflow**: User A attempts `CREATE /users/userA/videos/v1` with 15 `tags` -> `PERMISSION_DENIED`.
9. **Type poisoning on whitelisted field**: User A attempts `UPDATE /users/userA/videos/v1` setting `confidence: "high"` -> `PERMISSION_DENIED`.
10. **Invalid status enum**: User A attempts `CREATE /users/userA/videos/v1` with `status: "HACKED"` -> `PERMISSION_DENIED`.
11. **Log tampering**: User A attempts `UPDATE /users/userA/logs/l1` modifying `message` -> `PERMISSION_DENIED`.
12. **Oversized payload DoS**: User A attempts `CREATE /users/userA/videos/v1` with a 5,000-char `description` -> `PERMISSION_DENIED`.
