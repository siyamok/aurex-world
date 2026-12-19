# AUREX'S WORLD

Anonymous text chat: join the lobby to talk with everyone, or get matched with one random stranger.

## Local e cholano

```bash
npm start
```

Browser-e `http://localhost:3000` khulun. Duita tab-e test korun.

## Files

- `server.js` - server (no dependencies)
- `index.html` - page
- `package.json` - `npm start` script
- `reports.jsonl` - user report (auto toiri hoy, git-e upload hobe na)

## Internet-e deploy (Render, free)

1. Code-ta GitHub repo-te rakhun.
2. https://render.com e account khulun, GitHub connect korun.
3. **New + → Web Service** → repo select korun.
4. Settings:
   - Build command: `npm install` (ba faka rakhun)
   - Start command: `npm start`
   - Instance type: Free
5. **Create Web Service** click korun. Deploy hole `https://<name>.onrender.com` link pabe.

Notes:
- Free server kichu shomoy inactive thakle ghumay, prothom load-e 30-60 second lagte pare.
- Chat message server memory-te thake. Server restart hole sob chat hariye jay.
- `reports.jsonl` free server-e restart-e hariye jete pare. Report-er jonno database lagbe.

## Ektu khiyal rakhun

- 18+ gate ekta checkbox. Eta asol age verification na.
- Banned words list `server.js`-er `BLOCKED` array-te ache, nijer moto bodlan.
- Public launch-er age legal terms ar privacy policy likhe nin.
