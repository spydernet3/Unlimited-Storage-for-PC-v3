# tgdrive: your Telegram channel as a Windows drive

## One-time setup (Windows 10/11)
1. Install Node.js 20+ from nodejs.org (skip if you have it).
2. Double-click `setup.bat` (installs WinFsp + rclone via winget, then `npm install`). Accept the admin prompt.
3. Open a NEW terminal in this folder and run `node tgdrive.js login`
   - api_id / api_hash: create your own at https://my.telegram.org -> API development tools
   - then your phone number, the code Telegram sends, drive letter (T:), and encryption (answer y)

## Every day
Double-click `start.bat` (enter your encryption password). `T:` appears in This PC.
Copy, open, play, rename and delete files as on any drive. Close the window (or Ctrl+C) to unmount.

## Make the drive permanent (no window, starts with Windows)
Double-click `autostart-on.bat` once (enter your encryption password once). From then on `T:` appears by itself every time you
sign in to Windows. `stop.bat` unmounts it, `autostart-off.bat` removes autostart and forgets the saved password. Log: `%USERPROFILE%\.tgdrive\tgdrive.log`.
Trade-off: the encryption password is then saved (encrypted with Windows DPAPI), so anyone signed in to your Windows account can open the drive.

## Other commands
- `node tgdrive.js list`          show the index
- `node tgdrive.js rebuild`       restore everything on a new PC (same Telegram account + same password)
- `node tgdrive.js set-drive Z:`  change the drive letter

## Security notes (read this)
- Encryption: AES-256-GCM in 64 KiB chunks, a fresh key per file from scrypt(password, random salt). Any modification, swap,
  reorder or truncation of stored data is detected and the read fails instead of returning altered data.
  File names are hidden from Telegram (random names, encrypted index copy). Telegram still sees: file count, sizes, upload times.
- Your password is the weak point: use a long passphrase. Anyone who copies the ciphertext can guess passwords offline (scrypt slows this).
  Forget it = data is gone. It is never saved; it is asked at every start.
- Your Telegram login (api_hash + session) is stored encrypted with Windows DPAPI. Whoever gets that session controls your WHOLE
  Telegram account. Keep `%USERPROFILE%\.tgdrive` private and end the session on your phone (Settings > Devices) if the PC is lost.
- Files being written are staged by rclone in plain text on your disk for a couple of minutes (`%TEMP%\tgdrive-cache`). Turn on
  BitLocker for that drive. Nothing is securely wiped.
- The local server listens on 127.0.0.1 only and needs a random token that changes at every start.
- Deleting a file deletes it from Telegram permanently. No recycle bin.
- Not independently audited. Do not rely on it as your only copy.

## Good to know
- Files live in a private channel "MyTGDrive" in your account.
- Writes are staged on your disk first (rclone cache, up to 10 GB), then uploaded. Reads stream on demand.
- Speed is limited by Telegram (a few MB/s). Not for databases, node_modules or installed programs.
- Tests: `npm test` and `node test/rclone-check.js <path-to-rclone>`.
