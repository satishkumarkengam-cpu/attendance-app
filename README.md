# Attendance app: billing-PC punch screen + manager website

**Billing PC (Windows desktop app):** employees tap their name, enter a PIN, and the webcam takes a photo
of every punch in and out. Works without internet.

**Manager website (Netlify):** the billing PC uploads every punch and photo, so the manager can see
attendance from any phone or laptop, with a password. The website is view-only: nobody can punch from it.

```
Billing PC (punch screen)  ── uploads each punch + photo ──►  Netlify site (Functions + Blobs storage)
                                                                  ▲
Manager's phone / laptop, anywhere ─── password login ────────────┘
```

---

## 1. Billing PC

1. Put `AttendanceApp.exe` in its own folder, for example `C:\Attendance`. All data (attendance, photos, backups) is kept in that folder.
2. Double-click it. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway** (the app is new and not signed).
3. The punch screen opens. Click **Allow** for the camera.
4. Click **Admin** (bottom right), create the owner password, and add employees with a 4–6 digit PIN.

It adds an **Attendance** icon to the desktop and Start menu, and starts by itself when the PC is switched on.
A small black window also runs: minimise it, don't close it.

**Updating:** replace `AttendanceApp.exe` in the same folder and open it. It closes an older running copy by itself.
The version is shown at the bottom-left of the punch screen.

## 2. Manager website on Netlify (one time, about 10 minutes)

1. **Create a sync key** on the billing PC: **Admin → Manager website → Create a new sync key**. Copy it.
2. On **netlify.com**: **Add new site → Import an existing project → GitHub →** choose this repository.
   Leave the build settings as they are (they come from `netlify.toml`).
3. Before deploying, add **environment variables** (Site configuration → Environment variables):
   | Name | Value |
   |---|---|
   | `MANAGER_PASSWORD` | the password the manager will use to log in |
   | `SYNC_KEY` | the sync key from step 1 |
4. Click **Deploy**. Netlify gives you an address like `https://something.netlify.app`
   (you can rename it under Site configuration → Change site name).
5. Back on the billing PC: **Admin → Manager website**, paste the address (the key is already filled in), click **Connect**.
   Past records are uploaded automatically.

Open the address on the manager's phone and log in. Tip: "Add to Home screen" makes it an app icon.

**Changing a password or the sync key later:** change the environment variable in Netlify, then
**Deploys → Trigger deploy** (variables only take effect after a deploy). For a new sync key, also paste it on the billing PC.

### What the website shows
- **Today:** who is in, who came, who has not come, with today's photos and times.
- **Report:** any date range (up to 3 months at a time) or one employee, with photos, days and hours, CSV for Excel.
- "Billing PC last updated … ago", and a warning if the PC has not uploaded for over 3 hours during the day.

### Netlify usage (free plan: 300 credits a month)
- A punch is a small upload. It does **not** redeploy the site. ~600 punches a month ≈ 1 credit.
- Lists show small photo copies (about 5 KB); the full photo loads only when tapped, and stays cached on the phone.
- The page refreshes only while it is open on screen.
- A deploy (only when the code in GitHub changes, or after changing a variable) costs about 15 credits.
- If credits ever run out, the website pauses until next month; punching on the billing PC keeps working and uploads later.

### Security
- Employees cannot punch from the website; punching only works on the billing PC itself (the PC app accepts no connections from other devices).
- Website: password login, sessions last 12 hours, 10 wrong passwords lock that address for 15 minutes.
- Uploads need the sync key, which is stored on the billing PC behind the admin password.
- Photos are stored in your Netlify account (Netlify Blobs) and only shown after login.

---

## For developers
- `server.js` + `public/`: billing-PC app (Node 22, Express, built-in SQLite). Listens on 127.0.0.1:3737 only.
  Run: `npm install`, `npm start` (`NO_WINDOW=1` to not open a window, `DATA_DIR=...` for the data folder).
- `./build-exe.sh`: builds `dist/AttendanceApp.exe` (single file, Node SEA, no install needed).
- `web/`: manager website (static). `netlify/functions/api.mjs` → `netlify/lib/api.mjs`: the `/api/*` endpoints.
  Storage: Netlify Blobs store `attendance` (`meta`, `day/YYYY-MM-DD`, `photo/<install>/<month>/<file>`).
- Sync: each punch row has a `dirty` change counter; the PC uploads photos first, then records in batches, every minute
  and 2 seconds after each punch. Deleted punches are queued in `deleted_punches`.
