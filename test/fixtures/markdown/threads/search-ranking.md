---
thread_id: cmsg_fixture_001
title: Search ranking
state: working
created: 2026-10-14T05:00:00Z
last_activity: 2026-10-14T06:30:00Z
digest_updated: 2026-10-14T07:00:00Z
prs: [118, 120]
links: [https://example.invalid/artifact/1]
---

## Ask
Tune how the title matches count in the ranking.

## Where it stands
The title weight is now 1.4; recency decay is running in a branch.

## Decisions
- 2026-10-14: keep the stemmer simple.

```
## not a heading inside a fence
```

## Next steps
- Measure time cost of the ranking queries.
