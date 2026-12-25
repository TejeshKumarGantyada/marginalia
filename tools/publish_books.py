"""Upload the book files to your PRIVATE GitHub repo, where the site downloads them from (see SITE.md).

    backend\\.venv\\Scripts\\python tools\\publish_books.py --repo you/marginalia-books     (first time)
    backend\\.venv\\Scripts\\python tools\\publish_books.py                                 (afterwards)

Makes the .marginalia files of all processed books (only changed ones are made again), writes library.json and the
small covers the site shows, and pushes the folder book-files with git. It stops if the repo is public: the files are
whole books. Books you removed from the PC stay in the repo until you delete their file from book-files yourself.
"""
import argparse
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

import httpx
import make_book_file as mk

FOLDER = mk.ROOT / "book-files"


def git(*args, check=True, show=False) -> str:
    r = subprocess.run(["git", "-C", str(FOLDER), *args], capture_output=not show, text=True, encoding="utf-8")
    if check and r.returncode:
        sys.exit(f"git {args[0]} didn't work.\n{(r.stderr or '').strip()}")
    return (r.stdout or "").strip()


def repo_name(text: str) -> str:
    m = re.fullmatch(r"(?:https?://github\.com/|git@github\.com:)?([\w.-]+/[\w.-]+?)(?:\.git)?/?", text.strip())
    if not m:
        sys.exit(f"'{text}' doesn't look like a GitHub repo. Write it as yourname/marginalia-books")
    return m[1]


def make_sure_private(repo: str):
    """Asked without signing in, GitHub says 'not found' for a private repo and shows a public one."""
    try:
        code = httpx.get(f"https://api.github.com/repos/{repo}", timeout=20, follow_redirects=True,
                         headers={"User-Agent": "book-file-uploader"}).status_code
    except httpx.HTTPError as e:
        sys.exit(f"Couldn't reach GitHub ({e.__class__.__name__}). Nothing was uploaded.")
    if code == 200:
        sys.exit(f"STOPPED: {repo} is PUBLIC, so anyone could download your books. Nothing was uploaded.\n"
                 "Make it private: GitHub > the repo > Settings > General > Danger Zone > Change visibility.")
    if code != 404:
        sys.exit(f"Couldn't check that {repo} is private (GitHub answered {code}). Nothing was uploaded; try again later.")


def write_library() -> tuple[int, list[str]]:
    """library.json + covers/<id>.jpg, from the files in the folder. Returns the book count and the files too big to upload."""
    covers = FOLDER / "covers"
    covers.mkdir(exist_ok=True)
    books: dict[str, dict] = {}
    too_big = []
    for f in sorted(FOLDER.glob("*.marginalia"), key=lambda p: p.stat().st_mtime):  # newest last
        d = mk.read_book(f)
        if not d:
            sys.exit(f"{f.name} is damaged. Delete it and run this again.")
        size = f.stat().st_size
        if size > mk.GITHUB_LIMIT:
            print(f"  left out: {f.name} is over GitHub's 100 MB limit")
            too_big.append(f.name)
            continue
        b = d["book"]
        if b["id"] in books:
            print(f"  '{books[b['id']]['file']}' is an older copy of '{f.name}' (renamed book); the newer one is used")
        entry = {"id": b["id"], "title": b["title"], "author": b["author"], "page_count": b["page_count"],
                 "file": f.name, "size": size, "hash": d.get("hash", ""), "cover": False}
        with zipfile.ZipFile(f) as z:
            if "cover.jpg" in z.namelist():
                small = mk.jpeg(z.read("cover.jpg"), 360, 80)
                c = covers / f"{b['id']}.jpg"
                if not c.exists() or c.read_bytes() != small:
                    c.write_bytes(small)
                entry["cover"] = True
        books[b["id"]] = entry
    for c in covers.glob("*.jpg"):
        if c.stem not in books:
            c.unlink()
    lib = {"format": "marginalia-library", "version": 1, "books": sorted(books.values(), key=lambda x: x["title"].lower())}
    (FOLDER / "library.json").write_text(json.dumps(lib, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    return len(books), too_big


def main():
    ap = argparse.ArgumentParser(description="Upload book files to a private GitHub repo")
    ap.add_argument("--repo", help="yourname/reponame (only needed the first time)")
    ap.add_argument("--check", action="store_true", help="prepare the folder but don't upload")
    a = ap.parse_args()

    mk.make_all(FOLDER)
    if not (FOLDER / ".git").exists():  # its own repo: never the one with the app's code
        git("init", "-b", "main")
        (FOLDER / ".gitattributes").write_text("*.marginalia binary\n*.jpg binary\nlibrary.json text eol=lf\n", newline="\n")
        (FOLDER / ".gitignore").write_text("*.part\n", newline="\n")
    n, too_big = write_library()
    if a.check:
        print(f"{n} books ready in {FOLDER} (not uploaded)")
        return

    remote = git("remote", "get-url", "origin", check=False)
    if a.repo:
        url = f"https://github.com/{repo_name(a.repo)}.git"
        git("remote", "set-url" if remote else "add", "origin", url)
        remote = url
    if not remote:
        sys.exit("Which repo? Run it once with  --repo yourname/marginalia-books")
    repo = repo_name(remote)
    make_sure_private(repo)
    git("add", "-A", "--", ".", *[f":(exclude,literal){name}" for name in too_big])
    if git("diff", "--cached", "--name-only"):
        git("commit", "-m", f"Library: {n} books")
    print(f"Uploading to {repo} (GitHub may ask you to sign in)...")
    git("push", "-u", "origin", "main", show=True)
    print(f"Done: {n} books are in {repo}. Open the site and they appear in your library.")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
