# tgdrive: your Telegram channel as a Windows drive

## One-time setup (Windows 10/11)
1. Install Node.js 20+ from nodejs.org (skip if you have it).
2. Double-click `setup.bat` (installs WinFsp + rclone via winget, then `npm install`). Accept the admin prompt.
3. Open a NEW terminal in this folder and run `node tgdrive.js login`
   - api_id / api_hash: create your own at https://my.telegram.org -> API development tools
   - then your phone number, the code Telegram sends, drive letter (T:), and encryption (answer y)

## Every day
Double-click `start.bat` (enter your encryption password). `T:` appears in This PC.
Copy, open, play, rename and delete files as on any drive. Close the window (or Ctrl+C) to unmount; wait for pending uploads
to finish before shutting down.

## Make the drive permanent (no window, starts with Windows)
Double-click `autostart-on.bat` once (enter your encryption password once). From then on `T:` appears by itself every time you
sign in to Windows. `stop.bat` unmounts it, `autostart-off.bat` removes autostart and forgets the saved password. Log: `%USERPROFILE%\.tgdrive\tgdrive.log`.
Trade-off: the encryption password is then saved (encrypted with Windows DPAPI), so anyone signed in to your Windows account can open the drive.

## Other commands
- `node tgdrive.js list`          show the index
- `node tgdrive.js rebuild`       restore everything (run `login` first on a new PC; same Telegram account + password)
- `node tgdrive.js set-drive Z:`  change the drive letter

## Security notes (read this)
- Encryption: AES-256-GCM in 64 KiB chunks, a fresh key per file from scrypt(password, random salt). Each requested chunk is
  authenticated; a full-file read verifies every chunk. A partial/range read does not verify chunks outside the requested range.
  File names are hidden from Telegram (random names, encrypted index copy). Telegram still sees: file count, sizes, upload times.
- Your password is the weak point: use a long passphrase. Anyone who copies the ciphertext can guess passwords offline (scrypt slows this).
  Forget it = data is gone. It is asked at every start. It is only stored (DPAPI-encrypted) if you use `autostart-on`.
- Your Telegram login (api_hash + session) is stored encrypted with Windows DPAPI. If DPAPI is unavailable, saving refuses to
  fall back to plain text (advanced, not recommended override: `TGD_ALLOW_PLAINTEXT_SECRETS=1`). Whoever gets that session
  controls your WHOLE Telegram account. Keep `%USERPROFILE%\.tgdrive` private and end the session on your phone
  (Settings > Devices) if the PC is lost.
- Files being written are staged by rclone in plain text on your disk until the upload finishes (`%TEMP%\tgdrive-cache`), which
  can take longer than a few minutes for large files. Turn on BitLocker for that drive. Nothing is securely wiped.
- In autostart mode, uploads and errors are appended to `%USERPROFILE%\.tgdrive\tgdrive.log` with local file paths.
  Protect that folder as you would protect the files themselves.
- The local server listens on 127.0.0.1 only and needs a random bearer token that changes at every start.
- Deleting a file deletes it from Telegram permanently. No recycle bin. Moving/copying onto an existing folder is refused;
  delete the destination first if you really want to replace it.
- A corrupt or unreadable `index.json` stops startup instead of being treated as an empty drive. Restore it from backup or run
  `rebuild`; this prevents an empty index from replacing a good Telegram index backup.
- Not independently audited. Do not rely on it as your only copy.

## Good to know
- Files live in a private channel "MyTGDrive" in your account. Keep that name: the drive finds its storage channel by name
  when the saved channel id is not available (new PC, re-login).
- Writes are staged on your disk first (rclone cache, up to 10 GB), then uploaded. Reads stream on demand.
- Deleting, renaming and overwriting answer immediately; the Telegram cleanup runs in the background, so Explorer never waits for
  it. If Telegram stops responding, a read fails after about a minute and rclone retries instead of Explorer freezing until a
  restart.
- If you set a custom `TGD_PART_SIZE`, the value is recorded in `index.json` and inside the Telegram index backup; the same value
  is required on another PC (a mismatch stops `rebuild` with the exact value to use).
- Speed is limited by Telegram (a few MB/s). Not for databases, node_modules or installed programs.
- Tests: `node test/run.js` and `node test/rclone-check.js <path-to-rclone>` (`npm test` may be blocked by the PowerShell
  execution policy; use the direct node command in that case).
