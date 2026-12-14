# tgdrive v3: your Telegram channel as a Windows drive (T:)
 
tgdrive stores your files in a **private Telegram channel** (`MyTGDrive`) and shows them as a normal drive (`T:`) in File Explorer.
Files are encrypted on your PC before they are uploaded.
 
> **Which version do you need?** v3 needs the internet every time you open a file. If you want files to keep working offline, use **v4** (see the comparison table below).
> Neither version has been independently audited. Keep important files in a second place as well.
 
---
 
## 1. What you need
 
- Windows 10 or 11
- Node.js 20 or newer (https://nodejs.org, choose the LTS version)
- A Telegram account, and an `api_id` and `api_hash` from https://my.telegram.org -> API development tools
- Internet connection for setup
 
---
 
## 2. Extract the zip and open it in Command Prompt
 
1. Right-click the zip file -> **Extract All...** -> choose a short folder such as `C:\tgdrive` -> **Extract**.
2. Open the extracted folder until you see `tgdrive.js`, `start.bat` and `setup.bat` (you may have to open a second `tgdrive` folder inside the first).
3. Click the **address bar** at the top of the folder window, type `cmd` and press **Enter**.
   A black Command Prompt window opens already inside this folder.
   (Other way: press `Win + R`, type `cmd`, press Enter, then type `cd /d C:\tgdrive` and press Enter. Use your own folder path.)
 
---
 
## 3. One-time setup
 
1. Double-click **`setup.bat`** and accept the administrator prompt. It installs WinFsp (the drive driver), rclone, and the packages.
   If `winget` is not available on your Windows, install these by hand: WinFsp from https://winfsp.dev and rclone from https://rclone.org/downloads, then run `npm install` in the folder.
2. **Close the window and open a NEW Command Prompt** in the folder (section 2). This is needed so Windows finds the new programs.
3. Run:
   ```
   node tgdrive.js login
   ```
4. Answer the questions:
   - `api_id` (numbers only) and `api_hash` (32 letters/numbers) from my.telegram.org
   - Phone number with country code, for example `+91...`
   - The code Telegram sends you
   - **2-step verification password:** each key you type shows a `*`, and you can paste with right-click. Leave it blank only if you have no 2-step password.
   - Drive letter (press Enter for `T:`)
   - Encrypt files? Type `y` (recommended)
5. You will see `Saved.`
 
---
 
## 4. Manual start (only if you do NOT use autostart)
 
> **You do not need this section if you do section 5.** With autostart on, the drive starts by itself every time you sign in to Windows. You never need to click `start.bat` again.
 
 
1. Double-click **`start.bat`** and enter your encryption password (the first time you choose it twice).
2. `T:` appears in **This PC**. **Keep the window open.** Press `Ctrl + C` to unmount.
3. Copy, open, rename and delete files like on any drive.
 
> **Forgetting the encryption password means nobody can recover your files, including me.** Write it down somewhere safe.
 
---
 
## 5. Make the drive start with Windows (do this once, then forget it)
 
1. Double-click **`autostart-on.bat`** and enter your encryption password once.
2. Start it **this one time** without restarting: press `Win + R`, paste the line below and press Enter. You only run this once, right after `autostart-on.bat`:
   ```
   wscript "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\tgdrive-autostart.vbs"
   ```
3. **From now on you do nothing.** After every restart or sign-in, `T:` appears by itself 20 to 30 seconds later, with no window. No `start.bat` and no `Win + R` needed. At boot it retries for up to 10 minutes until the internet is ready.
 
| Action | Double-click | Command |
|---|---|---|
| Turn autostart on | `autostart-on.bat` | `node tgdrive.js autostart-on` |
| Turn autostart off (and forget the saved password) | `autostart-off.bat` | `node tgdrive.js autostart-off` |
| Stop / unmount the background drive | `stop.bat` | `node tgdrive.js stop` |
 
The encryption password is saved with Windows protection (DPAPI) when autostart is on, so anyone signed in to your Windows account can open the drive.
Log file: `%USERPROFILE%\.tgdrive\tgdrive.log`
 
---
 
## 6. All commands
 
| Command | What it does |
|---|---|
| `node tgdrive.js login` | Log in to Telegram, choose drive letter and encryption |
| `node tgdrive.js start` | Start the drive with a visible window |
| `node tgdrive.js list` | Show the list of stored files |
| `node tgdrive.js rebuild` | Restore your file list on a new PC (same Telegram account and password) |
| `node tgdrive.js set-drive Z:` | Change the drive letter |
| `node tgdrive.js autostart-on` / `autostart-off` | Turn autostart on or off |
| `node tgdrive.js stop` | Stop the background drive |
 
---
 
## 7. Version comparison (v3 and v4)
 
| Feature | **v3** (this file) | **v4** |
|---|---|---|
| Files stored encrypted in Telegram | Yes | Yes |
| Opening a file with internet | Streams from Telegram every time | Streams the first time, later opens from the PC copy |
| Opening a file without internet | Not reliable. Only works for about 2 minutes after you used it, and it can hang. | Works for files already read or saved on this PC. **Use v4** |
| Local copy kept on the PC | About 2 minutes | Up to a year, up to 30 GB (changeable). **Use v4** |
| Cache survives restart | No | Yes. **Use v4** |
| Drive when starting without internet | Does not appear until online | Appears, shows names, connects later. **Use v4** |
| Saving a file while offline | Copy looks done but the upload stalls | Error and automatic retry (untested). **Use v4** |
| Repeat opens use internet | Every time | Only the first time. **Use v4** |
| Disk space used on the PC | Very little | Up to the cache limit. **Use v3 if your disk is small** |
| Autostart, hidden mode, `stop.bat` | Yes | Yes |
| `set-cache` and `make-offline.bat` | No | Yes. **Use v4** |
| Phone mode (`serve`, Termux) | No | Only in v5. **Use v5** |
 
---
 
## 8. Troubleshooting
 
### The PC is frozen, the screen is white, or File Explorer is not responding
The drive can stall when there is no internet, and Windows waits for it. Do this:
 
1. Press `Ctrl + Shift + Esc` to open **Task Manager** (or `Ctrl + Alt + Delete` -> Task Manager). Click **More details** if you only see a small window.
2. Open the **Details** tab.
3. Select **`rclone.exe`** and click **End task**. This usually frees the system right away.
4. Also end `node.exe` and `wscript.exe` if they are listed.
5. If the taskbar or menu bar is missing or Explorer is white: **File -> Run new task**, type `explorer.exe` and press Enter. Wait 20 to 30 seconds and the menu bar comes back.
6. Stop it from happening at the next sign-in: **File -> Run new task**, type `shell:startup`, press Enter, and delete `tgdrive-autostart.vbs`.
7. Restart the PC once.
 
### Task Manager will not open
1. Hold the power button to turn the PC off, then turn it on. Do this 3 times in a row to reach the blue recovery screen.
2. Choose **Troubleshoot -> Advanced options -> Startup Settings -> Restart**, then press `4` for Safe Mode.
3. In Safe Mode press `Win + R`, type `shell:startup`, and delete `tgdrive-autostart.vbs`. Restart normally.
4. Still not working: on the recovery screen choose **System Restore** and pick a point from before the install. Your personal files stay.
5. Last step: uninstall **WinFsp** from Settings -> Apps.
 
### To reduce freezes
- In File Explorer: **View -> Options -> View**, tick **Always show icons, never thumbnails**, and close the Preview pane. Thumbnails make Explorer open many files at once.
- Don't use `T:` without internet in v3. Use v4 for offline use.
- Don't run programs, databases or `node_modules` from `T:`.
 
### Errors you may see
 
| Message | What to do |
|---|---|
| `WinFsp is not installed` | Run `setup.bat`, or install WinFsp from winfsp.dev |
| `rclone not found` | Run `setup.bat`, then open a NEW Command Prompt |
| `Drive T: is already in use` | Run `node tgdrive.js set-drive Z:` or stop the other drive with `stop.bat` |
| `Telegram session expired` | Run `node tgdrive.js login` again, then `autostart-on.bat` again if you use autostart |
| `Wrong password` | Use your encryption password, not the Telegram 2-step password |
| `api_hash must be exactly 32 characters` | Copy it again from my.telegram.org |
| `PASSWORD_HASH_INVALID` at login | That is the Telegram 2-step password (Settings -> Privacy -> Two-Step Verification) |
| `T:` does not appear after restart | Wait one minute, then check `%USERPROFILE%\.tgdrive\tgdrive.log` |
| `node` is not recognized | Install Node.js, then open a NEW Command Prompt |
| Autostart says it needs the password | Run `autostart-on.bat` again |
 
### Where things are stored
- `%USERPROFILE%\.tgdrive\config.json`: Telegram login (protected with Windows). **Never upload or share this folder.**
- `%USERPROFILE%\.tgdrive\index.json`: your file list
- `%TEMP%\tgdrive-cache`: temporary copies (about 2 minutes)
 
### Uninstall
1. Run `autostart-off.bat`, then `stop.bat`.
2. Delete the tgdrive folder.
3. Optional: delete `%USERPROFILE%\.tgdrive` (local login and list; your files stay on Telegram).
4. Optional: uninstall WinFsp and rclone from Settings -> Apps.
 
---
 
## 9. Security notes
 
- Encryption: AES-256-GCM in 64 KiB chunks, a new key per file derived from your password. Changes to stored data are detected.
- Telegram can see how many files you have, their sizes and upload times, but not names, folders or contents.
- Your Telegram session gives access to your whole account. If the PC is lost, end the session in Telegram -> Settings -> Devices.
- A plain copy of files being written sits in `%TEMP%\tgdrive-cache` for about 2 minutes. Use BitLocker.
- Deleting a file deletes it from Telegram permanently. There is no recycle bin.
- Don't delete or edit messages in the `MyTGDrive` channel by hand.
- Speed depends on Telegram and your internet (a few MB/s).
 
