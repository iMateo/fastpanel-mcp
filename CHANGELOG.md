# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/), and this project adheres to
[Semantic Versioning](https://semver.org/).

## [1.3.1] - 2026-12-06

Security release. **39 tools** (unchanged). See [SECURITY.md](SECURITY.md) for the trust model.

### Security

- **Option injection in `site_files_upload` (High).** A `local_path` starting with `-` (e.g.
  `--rsh=/path/cmd`) was passed to `rsync`/`scp` as an option and could execute an arbitrary
  local command. Both now receive `--` before positional arguments; `local_path` starting with
  `-` is rejected; the path is resolved to an absolute path (rsync trailing-slash semantics
  preserved) and must exist. Reported by Dmitry Sergeev (GitHub issue #1).
- **Local file exfiltration via `site_files_upload` (High).** `local_path` was unrestricted, so
  a prompt-injected model could publish `~/.ssh` keys or client configs into a public web root.
  The real (symlink-resolved) path is now refused if it is, is inside, or contains a
  credential/config location (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`,
  `~/.docker`, `~/.config`, `~/.claude`, `~/.claude.json`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`,
  `~/.git-credentials`, `~/.gitconfig`, `~/.password-store`, `~/.local/share/keyrings`,
  `~/.terraform.d`, `~/.vault-token`, shell history/rc files (`~/.bash_history`,
  `~/.zsh_history`, `~/.bashrc`, `~/.zshrc`, `~/.zshenv`, `~/.zprofile`, `~/.profile`),
  `~/Library`, `/etc`, `/root`, `/private/etc`, `/var/root`). New optional allowlist
  `FASTPANEL_UPLOAD_ROOT`.
- **Web-root confinement trusted panel data (Medium).** `index_dir` must now be a clean
  absolute path (safe characters, no `.`/`..`, no segment starting with `-`) strictly below
  `FASTPANEL_WEB_BASE` (new, default `/var/www`); the owner username and database names are
  validated too. `site_update` can no longer point a docroot outside the site owner's home
  (`<FASTPANEL_WEB_BASE>/<owner.username>/`) — another tenant's directory is refused.
- **Root followed tenant-controlled symlinks (Medium).** `site_file_put`, `site_files_upload`
  and `site_files_deploy` run a remote preflight that resolves real paths and refuses if the
  web root or destination leads through a symlink out of the site, re-checked after `mkdir`.
  `site_file_put` refuses a symlink/non-regular target and writes via an `O_EXCL` temp file
  renamed into place; `chown` uses `-h -P`; deploy extracts with `--no-same-owner
  --no-same-permissions`. A residual check-then-write race is documented in SECURITY.md.
- **`mailbox_password_get` was annotated read-only (Medium).** It returns a plaintext secret;
  it now has `readOnlyHint: false` so MCP clients ask for approval instead of auto-approving.
- **Untrusted log content (Low/Medium).** `site_logs` results carry an
  `untrusted_content_notice`; the tool description warns that logs are attacker-writable.
- **TLS verification (Medium, config).** `.env.example` no longer enables
  `FASTPANEL_INSECURE_TLS=1`; the server warns on stderr when it is set. New
  `FASTPANEL_CA_FILE` pins a self-signed panel certificate with verification kept on.
- **Argument hygiene (Low).** rsync's `-e` string quotes values containing spaces/quotes;
  `FASTPANEL_SSH_PORT` / timeouts must be sane integers; `FASTPANEL_SSH_HOST` / `_USER` may not
  start with `-` or contain whitespace; `site_doctor` passes `--` to `stat`/`dirname`/
  `systemctl` and syntax-checks `index_dir`; `site_backend_update` redacts environment values
  (`KEY=***`) in logs and dry-run previews.
- **Dependencies.** `@modelcontextprotocol/sdk` ^1.32.2, `undici` ^7.30.5, `zod` ^4.6.7
  (`npm audit --omit=dev`: 0 vulnerabilities).

### Fixed

- **SSH-backed write tools bypassed the write-token gate.** `site_file_put`,
  `site_files_upload`, `site_files_deploy`, `database_dump` and `database_import` only use SSH,
  so the REST client's `FASTPANEL_WRITE_TOKEN` check never ran and they executed without it.
  They now fail closed with the same `FastPanelWriteDisabledError`; a `dry_run` preview still
  works without the token (as for REST writes).
- **`site_update` / `site_ssl_update` dropped manual mode.** `site_update` always sent
  `manual_changes:false` and `site_ssl_update` defaulted it to `false`, so on a site in manual
  mode the panel regenerated the vhost and discarded hand-written nginx config. Both now read
  the site and resend its CURRENT `manual_changes` unless the caller passes one explicitly
  (`site_update` gained the optional parameter; `site_ssl_update`'s is optional with no
  default). If the panel does not report the field, they refuse instead of guessing. The value
  is shown in the dry-run preview.
- **`site_backend_update` defaulted `manual_changes` to `false`** on `PUT
  /api/sites/backend/{id}`. The parameter is now optional with no default; when omitted the
  current value is sent: `main_backend.manual_changes` if the panel reports it, else the
  site-level `manual_changes`, else `false` as before (not refused — which field the panel
  returns for backends is not yet verified live). The dry-run preview shows the resolved value
  and `manual_changes_source`.
- **`site_files_upload` rewrote the whole destination tree.** It ran `chown -R` and
  `chmod 755/644` over everything under the destination, so a tenant's `secret.env` (600) or
  `run.sh` (750) became 644 after uploading an unrelated file. Now only entries the transfer
  created or replaced (ctime newer than a root-only marker created before the transfer, outside
  the web root) plus directories it created are chowned/normalised; untouched files keep their
  owner and mode. A directory that only gained/lost entries (including via `delete:true`) is
  still set to 755 and chowned.
- **`site_files_deploy`** likewise chowned the whole destination (`chown -R`); it now chowns
  only what tar wrote and the directories it created, and no longer leaves the intermediate
  directory of a nested `dest_subpath` (`a` for `a/b`) owned by root. `site_file_put` chowns
  only directories it created instead of `chown -R` on the first path segment.
- **Intermittent `other side closed` on REST writes.** undici reused keep-alive connections
  that the panel had already closed, so roughly every third request in a process could fail —
  for a write, without knowing whether it applied. Every request now uses a fresh connection
  (`connection: close`); a GET (and only a GET) is retried once after a socket error. Writes
  are never retried.
- **Test suite on macOS.** The remote-preflight tests need GNU coreutils and are now skipped
  with a reason on hosts without them instead of failing; the local-path test uses
  `/etc/hosts` (present on Linux and macOS).

### Added

- `npm test` — Node built-in test runner suite (`test/*.test.mjs`), including a regression
  test that runs real `rsync` against the upload argv and integration tests of the remote
  preflight scripts against planted symlinks, tool-handler tests with fake client/SSH objects
  (write-token gating, `manual_changes`, docroot confinement), and a localhost HTTP test for
  connection handling.
- `SECURITY.md`.

### Known issues

- **`site_update` does not change `index_dir`.** Verified on a live panel: the
  `PUT /api/sites/{id}` returns 200 but the document root stays the same — the panel's real
  write path for the docroot is a different, not yet identified request. Use the panel UI to
  move a docroot and check `site_get` after any `site_update` call.
- **Residual symlink race (TOCTOU) in the file tools** — check-then-write; a tenant who swaps a
  path component for a symlink between the check and the write can still redirect a root
  write. See [SECURITY.md](SECURITY.md).
- The ctime-based selection in `site_files_upload`/`site_files_deploy` also normalises tenant
  files changed in the ~1–2 s before the transfer or concurrently with it.

## [1.3.0] - 2026-11-12

Mailbox management with an optional local password store. **39 tools** total.

### Added

- **`email_domains_list`** / **`email_domain_dkim_get`** / **`mailboxes_list`** / **`mailbox_get`** —
  read email domains, their DKIM record and mailboxes (size, quota, redirects, aliases, flags).
- **`mailbox_create`** / **`mailbox_update`** — create mailboxes and change password, quota,
  redirects, aliases, enabled state. `mailbox_update` is partial: it reads the box and re-sends
  untouched fields.
- **`generate_password: true`** on both write tools — FastPanel exposes mailbox passwords through
  no supported API/CLI path, so the tool mints a strong password and returns it exactly once in
  the result (never in logs or dry-run previews).
- **Mailbox password store** (opt-in, `FASTPANEL_PASSWORD_STORE=keychain`, macOS) — every
  password set through `mailbox_create` / `mailbox_update` is also saved to the login Keychain;
  **`mailbox_password_get`** reads it back and `mailboxes_list` flags `password_stored` per box.
  The secret reaches `security` over stdin, never argv.

## [1.2.0] - 2026-07-26

Security-review hardening and file-deployment tooling. **32 tools** total.

### Added

- **MCP tool annotations** on every tool (`readOnlyHint` / `destructiveHint` /
  `idempotentHint` / `openWorldHint`). Read-only diagnostics like `nginx_validate` and
  `site_doctor` are now correctly advertised as non-destructive, so MCP clients and external
  policy scanners stop lumping them in with mutating tools.
- **`site_configuration_update` auto-validation** — when SSH is configured, the tool runs
  `nginx -t` immediately after applying and **auto-reverts to the previous config** if the
  new one fails, so a bad edit can no longer leave nginx unable to reload. Opt out with
  `validate: false`. Without SSH the behaviour is unchanged (no validation).
- **`site_files_upload`** / **`site_files_deploy`** / **`site_file_put`** (SSH) — push files
  into a site's web root (rsync / git-or-tarball / inline), then `chown` to the site's owner
  so nginx/PHP-FPM can serve them. Reject destination paths that escape `index_dir` or contain
  shell-unsafe characters.

### Changed

- `site_configuration_update` now always snapshots the current config before writing (used both
  to back-fill omitted blocks and as the auto-revert target).

## [1.1.0] - 2026-06-06

Reliability, docroot/config tooling, host-level diagnostics, and an optional SSH layer.
**29 tools** total (up from 12).

### Added

- **Optional SSH layer** (`ssh.ts`) — opt-in via `FASTPANEL_SSH_HOST`, host-agnostic
  (host/user/port/key all from `FASTPANEL_SSH_*`). Shells out to the operator's own
  `ssh` client; no library dependency.
- **`site_update`** — change a site's document root (`index_dir`), with a
  `framework: "laravel" | "symfony"` preset that points the docroot at `public/`.
- **`site_logs`** — tail nginx/apache access/error logs over REST
  (`GET /api/sites/{id}/log/{lines}/{type}`), no SSH required.
- **`nginx_validate`** (SSH) — run `nginx -t` on the host to validate config before/after edits.
- **`site_doctor`** (SSH) — structured diagnosis: docroot existence, ancestor `o+x`
  traversal (the 750 → 404 trap), FPM socket, backend service, `nginx -t`.
- **`database_dump`** / **`database_import`** (SSH) — `mysqldump`/`mysql` for a local
  MySQL database, confined to a staging dir (`FASTPANEL_DUMP_DIR`).
- **`site_resources`**, **`backup_plans_list`**, **`me`**, **`settings_get`** — read tools.
- Computed `crt_path` / `key_path` on `certificates_list`.

### Changed

- **`site_backend_update`** now takes a site id and resolves the backend id internally
  (`PUT /api/sites/backend/{backend_id}`) — fixes a guaranteed 404. Backend fields are
  optional and merged from the current config.
- **`site_configuration_update`** supports partial updates (omitted blocks are back-filled
  from the current config) and warns that the first manual edit flips `manual_changes=true`.
- **`queue_active`** filters finished tasks and adds `meta.all_done` for deterministic polling.
- `sites_list` compact mode confirmed to include `index_dir`.

### Fixed

- Unwrap the `{data: …}` envelope on `GET /api/sites/{id}` and `…/configuration` — several
  tools were reading fields off the wrong object.
- Hardened SSH dump/import per security review: path sandboxing (reject paths outside the
  staging dir and `..`), `writeGuard` on `database_dump`, fail-closed DB validation, and
  no remote-stderr leakage in errors.

## [0.1.0] - 2026-04-21

Initial alpha: 12 tools over the FastPanel 2 REST API (sites, databases, users, DNS,
certificates, system load, queue) with the dual-token + `dry_run`/`confirm` write-safety model.

[1.2.0]: https://github.com/iMateo/fastpanel-mcp/releases/tag/v1.2.0
[1.1.0]: https://github.com/iMateo/fastpanel-mcp/releases/tag/v1.1.0
[0.1.0]: https://github.com/iMateo/fastpanel-mcp/releases/tag/v0.1.0
