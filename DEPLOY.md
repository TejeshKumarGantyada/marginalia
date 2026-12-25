# Running Marginalia on a free Oracle Cloud server (always on)

The whole app (reading, uploads with OCR, Ask-the-book, highlights, vocabulary) runs on a free
Oracle Cloud machine, at an HTTPS address that works from any phone or computer, behind a password.
Your PC can be switched off.

You do steps 1–3 once in the Oracle website (~20 minutes); step 4 is one command on the PC.

## 1. Create the Oracle account
1. Go to https://www.oracle.com/cloud/free/ → **Start for free**.
2. Pick your **home region** carefully — it can't be changed later and free machines only run there.
   Choose the one nearest you (for example *India South (Hyderabad)* or *India West (Mumbai)*).
3. Oracle asks for a card to verify you are a person. Always Free resources are not charged;
   you'd only pay if you later upgrade the account and create paid resources yourself.

## 2. Create the server
In the Oracle console: **☰ → Compute → Instances → Create instance**.
1. **Name**: `marginalia`.
2. **Image and shape → Edit**:
   - Image: **Change image → Ubuntu → Canonical Ubuntu 24.04** (not "Minimal").
   - Shape: **Change shape → Ampere → VM.Standard.A1.Flex**, **2 OCPUs, 12 GB memory**
     (the free allowance is 4 OCPUs / 24 GB in total).
   - If it says *Out of capacity*, try another *Availability domain* at the top of the page, or try
     again later (early morning works best). As a last resort pick **VM.Standard.E2.1.Micro**
     (AMD, 1 GB) — reading works fine, but OCR of new PDFs will be very slow.
3. **Add SSH keys**: choose **Generate a key pair for me** → **Save private key**.
   Move the downloaded file to `C:\Users\<you>\.ssh\oracle.key`.
4. **Boot volume**: leave the default (about 47 GB; up to 200 GB is free).
5. **Create**. When the instance shows *Running*, copy its **Public IP address** (e.g. `140.238.1.2`).

## 3. Open the web ports
On the instance page: **Primary VNIC → Subnet → Security → Default Security List →
Add Ingress Rules**:
- Source CIDR `0.0.0.0/0`, IP protocol **TCP**, destination port range `80,443` → **Add**.

(The setup script also opens these ports inside the server's own firewall.)

## 4. Upload Marginalia (on the PC)
Windows needs the key file to be private, once:
```powershell
icacls "$HOME\.ssh\oracle.key" /inheritance:r /grant:r "$($env:USERNAME):(R)"
```
Then, from the `Digital Library` folder (replace the IP):
```powershell
.\deploy\deploy.ps1 -Mode first -Server 140.238.1.2 -Key "$HOME\.ssh\oracle.key"
```
It asks you to choose a **website password**, then uploads the code, your whole library (~550 MB)
and your `.env` (your free Gemini key), installs everything and prints the address:
**`https://140-238-1-2.sslip.io`** (sslip.io is a free service that turns the IP into a name, so
the server can get a real HTTPS certificate).

Open it on the phone, log in once (the phone stays logged in for a year), then Chrome menu →
**Add to Home screen**. Offline downloads and the offline dictionary work as described in PHONE.md.

## Day to day
- **The server is now your main library.** Add books, highlights and notes there. The copy on the PC
  is not synced — think of it as an old snapshot.
- **Backup** (do it now and then), saved as `marginalia-backup-<date>.tar` in this folder:
  ```powershell
  .\deploy\deploy.ps1 -Mode backup -Server 140.238.1.2 -Key "$HOME\.ssh\oracle.key"
  ```
- **After code changes** on the PC (your library on the server is not touched):
  ```powershell
  .\deploy\deploy.ps1 -Mode update -Server 140.238.1.2 -Key "$HOME\.ssh\oracle.key"
  ```
  Add `-NewPassword` to change the website password (logs out every device).
- **Enriching a book** ("enrich book X" with Claude) works on the PC copy. For a book added on the
  server, first make a backup, stop Marginalia on the PC, rename `data` to `data.old` and extract the
  backup with `tar -xf marginalia-backup-<date>.tar`. After enriching, send the file up and it is
  picked up immediately:
  ```powershell
  scp -i "$HOME\.ssh\oracle.key" data\books\<id>\enrichment.json ubuntu@140.238.1.2:marginalia/data/books/<id>/
  ```
- **Logs**, if something misbehaves:
  ```powershell
  ssh -i "$HOME\.ssh\oracle.key" ubuntu@140.238.1.2 "sudo journalctl -u marginalia -n 50"
  ```

## Good to know
- Oracle may reclaim an Always Free machine that sits almost completely idle for 7 days. Regular
  reading usually prevents that; upgrading the account to *Pay As You Go* removes the rule while
  Always Free resources stay free (set a budget alert if you do).
- Ask-the-book and AI explanations use the Gemini free key from your `.env`. There's no local Ollama
  fallback on the server.
- If the HTTPS certificate fails (rare sslip.io rate limit), get a free name at https://www.duckdns.org
  pointing to the IP and add `-Domain yourname.duckdns.org` to the deploy command.
- Without `MARGINALIA_PASSWORD` in `.env` (the PC setup) there is no login, exactly as before.
