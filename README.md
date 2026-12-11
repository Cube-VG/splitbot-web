# SplitBot

[![Tests](https://github.com/Cube-VG/splitbot-web/actions/workflows/test.yml/badge.svg)](https://github.com/Cube-VG/splitbot-web/actions/workflows/test.yml)

**A free, open-source Telegram bot that splits group expenses, like Splitwise, but inside your group chat.**
It runs in a Google Sheet in your own Google account: no server, no app to install, nothing to pay.

[**Make your own →**](https://cube-vg.github.io/splitbot-web/setup.html) · [Try the demo app](https://cube-vg.github.io/splitbot-web/app.html?demo=1) · [Overview](https://cube-vg.github.io/splitbot-web/)

```text
Rahul:    @goa_money_bot dinner 2400 I paid, everyone except Amit
SplitBot: ✅ Dinner ₹2,400, paid by Rahul, split by Rahul, Priya and Riya (₹800 each)   [Undo] [Edit]

Priya:    🎤 "cab 600 maine diya, sab mein"
SplitBot: ✅ Cab ₹600, paid by Priya, split 4 ways (₹150 each)

Riya:     @goa_money_bot settle up
SplitBot: Only 3 payments settle everything:
          Amit → Rahul ₹1,050 · Priya → Riya ₹2,300 · Amit → Riya ₹650   [Pay] [Why?]
```

## Make your own SplitBot (about 8 minutes)

👉 **[Follow the step-by-step guide](https://cube-vg.github.io/splitbot-web/setup.html)**. It has copy buttons and links for every step, and it remembers where you stopped.

You need a computer, Telegram and a Google account. No card, no coding.

1. **Create a bot** in Telegram with [@BotFather](https://t.me/BotFather) (`/newbot`) and keep the token it gives you. Then send `/setprivacy`, pick your bot and tap **Disable**, so it can add everyone who writes in your group.
2. **[Make your copy of the SplitBot Sheet](https://docs.google.com/spreadsheets/d/1l6sCoCTVUmgUhzqAqsNgrlGGJRaAJUpIRo2Kl8kh4XU/copy)**. The bot comes inside it.
3. In your copy, open **Extensions → Apps Script → Deploy → New deployment → Web app**, with *Execute as: Me* and *Who has access: Anyone*. Google warns that the app isn't verified: click **Advanced → Go to SplitBot (unsafe)**. It's your own copy.
4. **Reload the Sheet → Split → Connect bot & AI…**, paste the token, add your Telegram @username and a free [Groq key](https://console.groq.com/keys). Then click **Connect & Test Bot**.
5. **Add the bot to your group.** It adds the admins at once. Reply to its welcome and tag everyone else (type @ and pick each name): one message from you, and nobody else has to do anything.

Rather not copy a Sheet? Create one at [sheets.new](https://sheets.new), open **Extensions → Apps Script**, paste [`dist/SplitBot.gs`](dist/SplitBot.gs) over everything in `Code.gs`, save, and carry on from step 3.

Stuck? **Split → Check Bot Status** in the Sheet fixes what it can and tells you the rest. The guide also has [answers to common problems](https://cube-vg.github.io/splitbot-web/setup.html#help).

## What it does

**With no AI:** unlimited expenses, groups and members; equal, except, exact, shares and % splits; simplified debts with a **Why?** button; UPI pay links (GPay, PhonePe, Paytm); 👍 payment confirmations; Undo and Edit; recurring expenses; reminders; a nightly summary; Splitwise CSV import and export; and a full Mini App inside Telegram.

**With a free AI key** ([Groq](https://console.groq.com/keys) for speed, [Gemini](https://aistudio.google.com/apikey) for bill photos): voice notes in any language (Hinglish too), bill photos with "tap your items", forwarded UPI screenshots, everyday sentences, questions ("how much on food?"), and prices looked up online. A looked-up price is saved only after someone taps ✅ Save.

**Works with no internet.** In the Mini App, tap **Add to home screen** once. SplitBot then opens from its own icon even offline, and expenses you add are kept on your phone and sent by themselves when you're back online. Each one is saved exactly once, however many times it's retried. The bot pins an **📊 Open SplitBot** message at the top of the group (make it an admin with *Pin messages*), and `/open` posts a fresh one.

**Activity.** Tap **Activity** in the app to see everything anyone did in the group, newest first: who added, edited (old → new), deleted or brought back an expense, payments, and people joining or leaving. Lines can't be edited or deleted from the app or the bot, so a deleted expense stays on record.

**All your groups in one app.** The home-screen app starts on **Groups**: your total across every group, then each group with what you owe or are owed. Tap one to open it; **☰** at the top of a group takes you back. Every group is kept on your phone, so each opens at once and works with no internet, and an expense that waited offline in one group is sent while any group is open. From Telegram the app still opens in the group you tapped. (Groups on someone else's SplitBot, with a different Sheet, are a separate app.)

**Leave or delete a group.** In the app, open **⋯ → Leave or delete**. Anyone can **Leave group** once their balance is zero, so nobody walks off owing; they drop out of new "everyone" expenses and can come back with **Rejoin**. Only the person who created the Telegram group sees **Delete group**: it wipes the group's expenses and payments for everyone, posts a note in the chat and removes SplitBot from it. Rows in your Sheet are never erased, so a deleted group can still be recovered by hand.

**Fast.** The app opens from what's on your phone at once. It then asks the server only "anything new?": an unchanged group answers in a few bytes, without reading the Sheet. While the app is open, others' changes appear within about 20 seconds.

Everything is free. There is no Pro tier.

## Your data and your costs

- **Your data stays in your Google Sheet.** There is no SplitBot server. The Mini App page loads from GitHub Pages and talks directly to your own Sheet. Every request is checked against Telegram's signature and the group's member list.
- **The AI only sees what it has to.** Messages the bot can't read on its own go to the AI service whose key you added (Groq or Google).
- **It's free.** Google Apps Script's free daily limits are far above what a friend group uses, and Groq and Gemini both have free tiers.
- **New groups need your OK.** If you set your Telegram @username, the bot asks you privately (✅ Allow / ❌ Decline) before anyone else's group can use it and your AI keys.

## Updating

**Split → Check version** in your Sheet tells you when a newer SplitBot is out. To update (your data stays):

1. In your Sheet, open **Extensions → Apps Script**, paste the new [`dist/SplitBot.gs`](dist/SplitBot.gs) over everything in `Code.gs`, and save.
2. **Deploy → Manage deployments → ✏️ → Version: New version → Deploy.** The address stays the same.
3. Reload the Sheet and click **Split → Check Bot Status**. Both versions it shows must match.

## For developers

```bash
npm test            # all tests, including the real bundle running against a fake Apps Script, Telegram, Groq and Gemini
npm run build:gas   # rebuilds dist/SplitBot.gs (+ docs/version.json) from gas-lib/ and gas-sheet/
npm run check:gas   # checks every file parses in an Apps Script V8 sandbox
npm run serve       # local server: the bot API at http://localhost:8787/exec, plus the Mini App
```

No dependencies: plain Node 18+ and Apps Script V8.

| Path | What's there |
|---|---|
| `gas-lib/` | The bot: money maths (`01_Money`), ledger (`02_Ledger`), debt simplifying (`03_Simplify`), message parser (`04_Parser`), Splitwise import/export, AI (Groq, Gemini, Claude), storage, Telegram, bot logic, Mini App API, entry points |
| `gas-sheet/` | Sheet menu and the **Connect** dialog |
| `dist/SplitBot.gs` | The generated single file people paste. Don't edit it by hand; run `npm run build:gas` |
| `docs/` | The website on GitHub Pages: overview, setup guide, Telegram Mini App (with `sw.js`, which keeps it working offline), UPI pay page |
| `test/` | Node tests, a simulated Apps Script world (`gas-sim.js`) and a Playwright UI check |

**Hosting the web pages yourself:** fork this repo, turn on GitHub Pages for `docs/`, and enter your `app.html` and `pay.html` addresses in **Connect → Advanced options**.

**Contributing:** issues and pull requests are welcome. Please run `npm run build:gas && npm test` before opening a PR, and never paste tokens or keys into issues.

## License

[AGPL-3.0](LICENSE). You can use, change and share SplitBot freely. If you run a changed version as a service for other people, you must share your changes under the same licence.
