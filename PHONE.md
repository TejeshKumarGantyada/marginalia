# Reading on your phone (and offline)

Want it to work with the PC switched off? See DEPLOY.md (free always-on server).

## Quick way — same Wi-Fi, no setup
Start Marginalia on the PC (`start.ps1`). It prints an address like `http://192.168.1.5:8000`.
Open that on your phone. Everything works **except offline reading** — browsers only allow
offline storage on secure (HTTPS) addresses.

## Best way — free HTTPS address with Tailscale (enables offline reading, works away from home)
1. Install **Tailscale** on the PC (https://tailscale.com/download) and on the phone (Play Store / App Store).
   Sign in with the same account on both.
2. In the Tailscale admin console (https://login.tailscale.com/admin/dns): turn on **MagicDNS** and
   **HTTPS Certificates**.
3. With Marginalia running, open PowerShell on the PC and run once:
   ```
   tailscale serve --bg 8000
   ```
   It prints an address like `https://my-pc.tail1234.ts.net`. It keeps working after restarts.
4. On the phone, open that address in Chrome → menu → **Add to Home screen** (it becomes an app).
5. In the library, tap **Download** under a book. Downloaded books open even when the PC is off or
   you have no internet. In Settings (Aa), tap **Download dictionary** so word meanings work offline too.
   (Ask, AI explanations and AI recaps still need the PC; highlights and saved words made offline aren't kept.)

To stop sharing: `tailscale serve reset`.

Only your own devices signed in to your Tailscale account can reach this address.
