# LPCL CricClubs Dashboard

This project reads the logged-in CricClubs LPCL web session, saves fresh local data, and serves a dashboard for Zebras X1.

## Run

```powershell
.\run.ps1
```

The runner uses Chrome on debug port `9222`. If that browser is not already open, it opens the LPCL login page and waits for you to sign in. After login, it refreshes `data/cricclubs-data.json` and opens the dashboard at `http://127.0.0.1:4173/`.

## Refresh Only

```powershell
& "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" scripts\refresh.mjs --port=9222
```

## Fast Updates

Recalculate insights from the existing scrape:

```powershell
& "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" scripts\refresh.mjs --analyze-only=true
```

Refresh only roster profile details:

```powershell
& "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" scripts\refresh.mjs --profiles-only=true --port=9222
```

## Notes

- The scraper only reads rendered CricClubs pages. It does not submit forms or change league data.
- The current setup targets LPCL club `1089463`, DivC league `78`, and Zebras X1 team `1046`.
- The dashboard refreshes whenever `run.ps1` or `scripts/refresh.mjs` is run again.
