# The server-less site

The same reader as on the PC, but as a plain website: no server, no login, no books inside it. Books come from
`.marginalia` files and stay in the browser of each device. Your PC copy of Marginalia keeps working as before.

## 1. Make the book files (on the PC)
```powershell
backend\.venv\Scripts\python tools\make_book_file.py --all
```
One book only (after adding or enriching it): give part of its title instead of `--all`.
```powershell
backend\.venv\Scripts\python tools\make_book_file.py "Kite Runner"
```
The files land in `book-files\`. They hold the text, pictures, cover, summaries, people, timeline, terms, places and
your reading position. The original PDF/EPUB and the "Original" page view stay on the PC.

**These files are whole books: never put them in a public repository.** `.gitignore` leaves out `book-files/`, `data/`
and `Raw PDFs/`.

## 2. Build and try the site
```powershell
cd frontend; npm run build:site; npm run preview:site
```
Open http://localhost:4180, press **+ Add book** (**+ Add** on a phone) and choose the files (several at once is fine).
The finished site is the folder `frontend\dist-site` (about 27 MB, nearly all of it the offline dictionary).

## 3. Your private GitHub library
The site can list and download your books from a **private** GitHub repo, so other devices don't need the files copied.

**a. Make the repo.** On https://github.com/new: name it `marginalia-books`, choose **Private**, and don't add a README,
.gitignore or license (it must start empty).

**b. Upload the books** from this folder on the PC, with your own GitHub name:
```powershell
backend\.venv\Scripts\python tools\publish_books.py --repo yourname/marginalia-books
```
The first time, a GitHub sign-in window may open. After adding or enriching books, run it again without `--repo`: only
changed books are made again. It refuses to upload if the repo is public.

**c. Make a read-only key** on https://github.com/settings/personal-access-tokens/new :
- Repository access: **Only select repositories** > `marginalia-books`
- Permissions > Repositories > **Contents: Read-only** (Metadata is added by itself). Nothing else.
- Expiration: your choice; when it runs out, make a new key and connect again.

Copy the key when it is shown (it starts with `github_pat_`); GitHub shows it once.

**d. Connect the site.** At the bottom of the library: **Connect your GitHub library**, then the repo and the key.
For the next device, open **GitHub library settings** > **Copy setup code** and paste that code there instead.
The code contains the key, and your Gemini key if you added one (step 5): treat it like a password. If it ever gets out,
delete the keys on GitHub and in Google AI Studio.

- Books already on a device show **Update** when the repo has a newer version. Highlights and your place are kept.
- To take a book out of the repo, delete its file from `book-files\` and run the upload again. It still stays in the
  repo's history (private).
- GitHub's limit is 100 MB per file; bigger books are left out with a message.

## 4. Publish on Vercel
The app's code goes in a **second, public** repo; Vercel builds the site from it. Books, `.env` and everything else in
`data/` are left out by `.gitignore`; only the free WordNet dictionary goes along, because the site needs it.

**a. Make the repo** on https://github.com/new: name it `marginalia`, choose **Public**, leave it empty.

**b. Upload the code** from this folder. Commits in a public repo show your email, so use GitHub's private address for
this project (it is on https://github.com/settings/emails and ends in `@users.noreply.github.com`):
```powershell
git init -b main
git config user.name "yourname"
git config user.email "12345678+yourname@users.noreply.github.com"
git add -A
git status --short | Select-String -NotMatch "data/dictionary"
git commit -m "Marginalia"
git remote add origin https://github.com/yourname/marginalia.git
git push -u origin main
```
Look at the list from `git status` before committing: no `.marginalia`, PDF, EPUB or `.env` may be in it.

**c. Connect Vercel.** Sign in on https://vercel.com/new with GitHub, give it access to the `marginalia` repo **only**
(not `marginalia-books`), choose **Import**, then **Deploy**. `vercel.json` has all the settings. Each later `git push`
updates the site.

**d. On the phone.** Open the address Vercel shows, connect your GitHub library (step 3d), download books, then
**Add to Home screen** in the browser menu.

Anyone who finds the address sees an empty reader, never your books. Search engines are asked not to list it. The page
may only contact itself, GitHub, Gemini, the map tiles and Google Fonts (`Content-Security-Policy` in `vercel.json`).

## 5. AI answers (optional)
Word meanings in context, simplify, explain, translate, Ask, AI recaps, and summaries / people / timeline for books that
aren't enriched. The browser asks Google's Gemini directly, with your own key.

1. Make a key on https://aistudio.google.com/apikey . To be sure it stays free, use a project **without billing**.
2. In the site: **AI answers** at the bottom of the library (or Reading settings), paste the key, **Save key**.

- Nothing is sent until you press an AI button; tapping a word only opens the offline dictionary and saved answers.
- What you ask about (the passage, or the chapter for a summary) goes to Google. On the free plan Google may use it to
  improve its products.
- Answers are saved on the device and open offline later. They are not in the backup file.
- When the free limit is reached, the site tries lighter models first, then asks you to wait.

## What to know
- Adding a newer file of the same book updates it. Highlights, words and your place are kept.
- **Remove** deletes a book's text from the device, not your highlights, words or place in it.
- Highlights, words and positions live only in that browser. **Save a backup file** (bottom of the library) and add that
  file on another device with **+ Add book**: it merges, and never deletes anything.
- Offline use needs HTTPS (or localhost), which Vercel and GitHub Pages both give.
