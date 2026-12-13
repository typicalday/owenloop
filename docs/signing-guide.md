# Signing & Trust Guide

Owenloop uses cryptographic Ed25519 signatures to prove **who authored a workflow** and **who produced every step output, judge verdict, and approval** — not just "someone with a valid API token."

> **Key architectural rule — the Hub is a courier, not a notary.**
> The Owenloop Hub (`api.owenloop.com`) **never holds private signing keys**, **never signs anything**, and **never decides trust**. It stores and relays signed DSSE envelopes verbatim. Every local Owenloop engine and shift verifies signatures independently against the public trust anchors pinned on that machine (`~/.owenloop/org-root.pub` and `~/.owenloop/allowed_signers`).

---

## The 3 Signing Surfaces at a Glance

| Surface | What it signs | Where the private key lives | What verifies it |
|---|---|---|---|
| **1. Execution & Identity Chain** (`org-root` → `grants` → runtime proofs) | Every workflow step submission, judge verdict, and human input | Local CLI/worker keys in OS Keychain / `~/.owenloop/keys/`; Org Root kept offline in a vault | Local `~/.owenloop/org-root.pub` + `~/.owenloop/grants/` + `~/.owenloop/revocations/` |
| **2. Browser Console Signing** (Hub web editor) | Clicking **"Publish signed"** in the Hub workflow editor (`origin.v1` DSSE) | Non-extractable WebCrypto Ed25519 key in browser **IndexedDB**, gated by **Touch ID / WebAuthn** | Same `org-root.pub` enrollment chain (a vouched admin/human signs a grant for the browser's public key) |
| **3. Bundle Release Signing** (`.wnlp.dsse`) | Packaged workflow release bundles (`owenloop publish`) | Release publisher's human Ed25519 key | `~/.owenloop/allowed_signers` when installing with `OWENLOOP_DEF_POLICY=enforce owenloop add` |

### How the Trust Chain Fits Together

1. **Org Root Key (the master stamp):** Created once by an org admin with `owenloop trust init`. Its private key (`org-root`) should be moved into a vault or password manager (e.g., Automic Vault, 1Password, or KMS). Its public key (`org-root.pub`) is distributed and pinned at `~/.owenloop/org-root.pub` on every teammate and worker machine.
2. **Enrollment Grants (signed permission slips):** Small signed DSSE files saying *"Typical Day authorizes this specific human, browser, or machine key."*
   - When an admin grants a teammate's human key with `--preset human-admin` (`--delegate 1`), that teammate's human key can automatically vouch for their own laptop's `machine:local` key during `owenloop setup` — no need to touch the Org Root key day-to-day.
3. **Automatic Runtime Signing:** Once keys and grants are in place, day-to-day `owenloop start` and `owenloop shift start` runs sign and verify every step automatically. Standing shifts automatically pull and cryptographically verify new org grants/revocations from the Hub against the pinned `org-root.pub`.

---

## Playbook 1: Org Admin (One-Time Setup)

### 1. Create the Org Root key (once per organization)
```sh
owenloop trust init
```
This creates:
- `~/.owenloop/org-root.pub` — safe to share; pin this file on every teammate laptop and worker host.
- `~/.owenloop/org-root` — **keep secret**. After minting your initial admin grant below, store this private key in your vault/password manager (e.g. Automic Vault via `av save --stdin OWENLOOP_ORG_ROOT_KEY_PRODUCTION`) and remove the plaintext `~/.owenloop/org-root` file from disk.

*(When you later need to sign a grant or revocation with a vaulted key, pass it over an anonymous file descriptor using `--signing-key-fd 3`, e.g. `av inject --mode=fd +OWENLOOP_ORG_ROOT_KEY_PRODUCTION:3 -- owenloop trust grant --signing-key-fd 3 ...`. Note: `ssh-keygen -Y` requires a file path, so the CLI stages the key inside a `0700` temp directory with `0600` permissions strictly for the signing step, zeroes and removes it immediately afterward before any disk output or `--relay` network I/O, and cleans it up on `SIGINT`/`SIGTERM`.)*

### 2. Set up your own machine & export your human public key
```sh
owenloop setup --hub https://api.owenloop.com
owenloop trust export human --hub https://api.owenloop.com
```
Copy the printed `openSshPublicKey` line and `principal` (e.g. `human:user_01...`).

### 3. Grant your own human key (with 1-hop delegation) and relay it
```sh
owenloop trust grant \
  --key "ssh-ed25519 AAAA... your-key" \
  --principal human:user_01... \
  --preset human-admin \
  --relay --hub https://api.owenloop.com
```
- `--preset human-admin` sets `--pools '*' --labels '*' --namespaces '*' --delegate 1` so your human key can automatically vouch for your laptops and teammates' browser keys.
- `--relay` pushes the signed grant envelope to the Hub (`/api/enrollments`) so other machines can pull and verify it with `owenloop trust sync`.

### 4. Trust your bundle publisher key (for signed `.wnlp` installs)
```sh
owenloop trust allow-signer \
  --key "ssh-ed25519 AAAA... your-key" \
  --principal you@yourorg.com
```

### 5. Verify everything
```sh
owenloop trust status --hub https://api.owenloop.com
owenloop doctor --hub https://api.owenloop.com
```

---

## Playbook 2: Onboarding a Teammate

### On the teammate's machine
1. Copy the organization's `org-root.pub` to `~/.owenloop/org-root.pub`.
2. Run `owenloop setup --hub https://api.owenloop.com` (works for both admins and non-admins; non-admins skip Scoped Identity creation cleanly and still get human login, signing keys, and harness plugins).
3. Export your public key and send it to an org admin:
   ```sh
   owenloop trust export human --hub https://api.owenloop.com
   ```

### On the org admin's machine
Mint and relay a grant for the teammate (`human-admin` if they should be able to delegate to their own machines via `owenloop setup`, or `human-author` for non-delegating authors):
```sh
owenloop trust grant \
  --key "ssh-ed25519 AAAA... teammate-key" \
  --principal human:user_... \
  --preset human-admin \
  --relay --hub https://api.owenloop.com
```

### Back on the teammate's machine
Sync the verified org grants locally and verify:
```sh
owenloop trust sync --hub https://api.owenloop.com
owenloop trust status --hub https://api.owenloop.com
```

---

## Playbook 3: Browser Console Signing ("Publish signed")

Browser signing lets authors click **"Publish signed"** inside the Hub web workflow editor (`/workflows`) without exposing any private key to the Hub:

1. Open **Settings → Signing & Trust** (`/settings/signing`) in the Hub Console and click **Enroll this browser**.
   - Your browser generates a non-extractable Ed25519 key in IndexedDB and binds it locally to Touch ID / Windows Hello / passkey verification.
2. Select an enrolled voucher (such as yourself or an org admin) and copy the generated `owenloop trust grant --payload -` command.
3. The voucher reviews the printed grant summary (principal, keyid, scope, delegation, validFrom) and confirms signing with `--yes` from their CLI:
   ```sh
   echo '<payload-json>' | owenloop trust grant --payload - --yes --signing-key <key-path> --relay --hub https://api.owenloop.com
   ```
   *(Or omit `--relay` with `--output -` and paste the signed DSSE JSON into the **Relay a signed grant or revocation** box on `/settings/signing`.)*
4. Refresh `/settings/signing` — the browser key badge updates to **Enrolled**.

> **Important notes about browser keys:**
> - Browser signing only signs **"Publish signed"** in the workflow editor (`origin.v1` DSSE). It is **not** used for starting runs, answering human gates, or CLI bundle publication (`publication.v1`).
> - Keys are strictly per-browser-profile and non-exportable. Clearing browser storage or clicking **Forget this key** permanently removes the local key handle, **but does not revoke it in the org roster**. Always run `owenloop trust revoke --key SHA256:... --principal human:<email> --relay` if a browser or device is lost or compromised.

---

## Playbook 4: Headless Workers & CI Machines

1. **Worker shifts (`work` scope):** In the Hub Console (**Settings → Worker credentials**), create a join code and run on the worker host:
   ```sh
   owenloop work join <ojc_code> --hub https://api.owenloop.com
   ```
   `work join` automatically provisions the host's `machine:local` Ed25519 signing key and prints the exact `owenloop trust grant --preset machine-worker --relay` command for an org admin to authorize it.
2. **Pin `org-root.pub`** at `~/.owenloop/org-root.pub` on the worker host.
3. **Run the shift:** When `owenloop shift start` launches, it automatically runs a verified trust sync (`GET /api/enrollments` checked against pinned `org-root.pub`) on startup and periodically in the background.
4. **CI bundle publishers (`author` scope):** Join codes (`ojc_`) are always capped at `work` scope and cannot push workflow bundles. For CI release jobs that run `owenloop publish` + `owenloop push --bundle`, mint an `author`-scoped Scoped Identity in **Settings → Worker credentials**, and add the CI publisher's public key to `~/.owenloop/allowed_signers` on consumer machines via `owenloop trust allow-signer`.

---

## Revoking a Lost or Compromised Key

```sh
owenloop trust revoke \
  --key SHA256:... \
  --principal human:user_... \
  --reason "lost laptop" \
  --effective-from 2026-12-13T00:00:00Z \
  --relay --hub https://api.owenloop.com
```
- `--effective-from` accepts epoch milliseconds, `YYYY-MM-DD` (interpreted as UTC midnight), or an ISO-8601 timestamp with an explicit timezone (such as `2026-12-13T00:00:00Z`). Backdating it invalidates artifacts produced after that cut-off.
- Standing shifts pick up relayed revocations automatically on their next sync, or operators can pull immediately with `owenloop trust sync`.

---

## Troubleshooting

| Symptom / Error | Likely Cause | Fix |
|---|---|---|
| `no org-root anchor is configured` / `no local organization root is configured` | `~/.owenloop/org-root.pub` does not exist on this machine | Org admin: `owenloop trust init`. Teammate/worker: copy your org's `org-root.pub` to `~/.owenloop/org-root.pub`. |
| `producer key 'SHA256:...' is not present in the local enrollment roster` | Producer's grant has not been minted or synced to `~/.owenloop/grants/` | Run `owenloop trust sync --hub <origin>`. If still missing, have an admin grant the producer key (`owenloop trust grant ... --relay`). |
| `producer-proof-refused` | Consumed artifact failed signature or chain verification | Check the worker stderr line `producer-proof-refused detail: ...` and run `owenloop trust status --hub <origin>`. |
| `ambiguous roster: multiple grant records for 'SHA256:...'` | Two different grant files exist for the same key (e.g., a manual local grant and a different hub-relayed grant) | Run `owenloop trust status` to inspect conflicting files in `~/.owenloop/grants/`, keep the authoritative one, and re-run `owenloop trust sync`. |
| `publication signer key 'SHA256:...' is not present in allowed_signers` | Bundle signer isn't listed in `~/.owenloop/allowed_signers` | Add the publisher's public key: `owenloop trust allow-signer --key "<ssh-ed25519 ...>" --principal <name>`. |
| `enrollment grants are stranded in the pre-rename directory` | Older install still has grants in `~/.owenloop/roster/` | Run the exact `mv` command printed in the error message and restart running shifts. |

For the full cryptographic wire specification, see [docs/crypto.md](crypto.md) and [docs/wire-contracts.md](wire-contracts.md).
