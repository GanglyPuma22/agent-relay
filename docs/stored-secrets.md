# Secrets stored before Hub knew their form

New patterns only cover new text. This finds what older builds stored, and replaces it when asked to.
Run both on the server's machine. Neither ever prints a value, only counts by kind, machine and date.

## Count

```
hub admin secrets scan            # by month; --by day, --json
```

It opens the database read-only, reads it in short pages, and can run while the server is up. It covers
messages, session titles, jobs, raw transcript copies, service requests, the routing and search logs, notes, health
and source errors, the list of unfinished work, skill changes and text files in the shared library. It counts what the
current patterns would hide, so a few will be examples or test values.

A key that turns up has been readable by every machine that can search. Replace it at its service first:
cleaning Hub doesn't make the old one stop working.

## Clean

```
hub admin secrets clean                                    # dry run: the same counts, nothing changed
systemctl --user stop hub-server
hub admin secrets clean --apply --backup ~/hub-before-clean.sqlite
systemctl --user start hub-server
```

With `--apply` it

1. refuses if the server, or anything else, has the database open, if this version's server hasn't started on it
   once, and if the disks lack room (up to four times the database's size, a quarter of it in the temp folder);
2. copies the database to the backup file (new, readable only by you) and checks the copy;
3. replaces each value with `[REDACTED:<kind>]`, in one transaction;
4. rebuilds the search index and the file, so no old text is left in either, then counts again;
5. drops the vectors of changed messages. The server embeds those again, from the clean text.

Search and transcript reads look the same afterwards, apart from the replaced values.

**If it is cut off** (a crash, a full disk), nothing is lost: SQLite puts the rows back, or has already replaced them
all. There is nothing to undo. Old text may still be in the file's free space, though, where a scan can't see it.
A `hub.sqlite.clean-unfinished` file marks this, and both commands say so. Run the clean again with another new
backup file.

To undo a clean, stop the server and copy the backup back. The other files must go first, `-journal` above all:
SQLite would replay it into the backup.

```
cd ~/.local/share/hub
rm -f hub.sqlite-wal hub.sqlite-shm hub.sqlite-journal hub.sqlite.clean-unfinished
cp ~/hub-before-clean.sqlite hub.sqlite
```

**The backup still holds everything that was removed**, so delete it once Hub looks right.

## What it can't reach

- The transcripts on each machine (`~/.claude`, `~/.codex`, …), which `hub show --raw` reads. They are redacted
  on the way out, but stay as they are on disk.
- Older backups and copies of the database, restic snapshots included.
- Text that already went to a model provider. The scan says how many of the messages have a vector now, which means
  their text went to the embedding provider; `hub ask` excerpts and routing decisions aren't counted.
- Jobs that haven't finished or whose question is still open, job permissions, open service requests, skill
  changes, and files in the shared library. The scan counts them separately. Delete a library file with `hub files`.
- Files waiting for another machine, under `file-inbox` in the data folder.
- The separate query-history file, when `query_log` captures payloads.
