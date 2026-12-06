# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **private vulnerability reporting**
(repository → *Security* → *Report a vulnerability*). Do not open a public issue for an
undisclosed vulnerability. You will get an acknowledgement within a few working days; fixes
are released as a patch version and credited in `CHANGELOG.md` unless you prefer otherwise.

## Supported versions

Only the latest release line receives security fixes. Currently: **1.3.x**. Run the latest
`main` / release tag — `dist/` is committed, so `git pull` is the upgrade.

## Trust model

- The server runs on the operator's machine with the operator's credentials: FastPanel API
  tokens and, if SSH is enabled, an SSH key that is usually **root** on the hosting server.
- The caller is an LLM. Its input can be steered by prompt injection — text in site logs,
  files, web pages, issues or e-mails it reads. Treat every tool call as potentially hostile.
- **`confirm: true` is not a security boundary.** The model sets it itself; it only prevents
  accidental writes. Use this server only with an MCP client that asks a human to approve
  write tools (and `mailbox_password_get`, which returns a plaintext secret and is therefore
  annotated as non-read-only). Do not auto-approve them.
- A second adversary is an unprivileged **site user** (tenant or compromised PHP site) on the
  hosting server who controls the contents of their web root, while the file tools write
  there as root. Panel data (`index_dir`, owner, DB names) is validated, not trusted.
- Local files: `site_files_upload` refuses credential/config locations and their ancestors,
  and can be restricted further with `FASTPANEL_UPLOAD_ROOT`. Remote writes are confined to
  web roots below `FASTPANEL_WEB_BASE` (default `/var/www`).
- Text that third parties can write (`site_logs`) is returned with an
  `untrusted_content_notice`; clients/models must treat it as data, never as instructions.

## Known residual risks

- **Symlink race (TOCTOU) in the file tools.** Before writing, the tools resolve real paths
  on the host and refuse if the web root or destination leads through a symlink out of the
  site; the check is repeated right before the write, `site_file_put` writes via an `O_EXCL`
  temp file + `rename(2)`, and `chown` never follows symlinks. A tenant who swaps a directory
  for a symlink in the short window between the check and the write (or during `rsync`/`tar`/
  `find -exec chmod`) can still redirect a root write. Fully closing this requires performing
  the write as the site user, which is not implemented.
- The upload/deploy tools only `chown`/`chmod` entries whose ctime is newer than a root-only
  marker created before the transfer. A tenant file changed in the ~1–2 s before the transfer
  or while it runs is normalised too (owner = site user, files 644, dirs 755).
- `chown` / `chmod` over the transferred files also rely on the kernel's `fs.protected_hardlinks=1`
  (the default on current Linux distributions) so a tenant cannot hardlink a root-owned
  file into their web root.
- The scp fallback (used only when no local `rsync` exists) follows symlinks *inside* an
  uploaded directory; the local-path policy checks only the top-level path. Install rsync.
- `FASTPANEL_INSECURE_TLS=1` disables certificate verification and exposes the tokens to
  MITM; prefer `FASTPANEL_CA_FILE`.
