---
title: Privacy
description: What leaves your computer, who gets it and how to stop it.
---

Last changed: 30 December 2026

Heldout is a free app that runs coding agents on your computer. This page says what leaves your computer, who gets it and how to stop it.

**Who is responsible:** Jayce Bordelon, [bordelonjayce@gmail.com](mailto:bordelonjayce@gmail.com). "I" below means this person.

## In short

- Heldout has no ads, no tracking and no analytics. I don't sell your data or train models with it.
- You sign in with Google. I keep your email address and what the sign-in needs with it, such as times and IP addresses.
- Your conversations stay on your computer and with the model provider you use. I get no copy.

## Your conversations

Heldout keeps the text of your conversation in a database on your computer, for as long as the session exists. After **New chat** or `/restart`, the old conversation is deleted 30 days later. Details of tool calls are kept for 30 days. The prompt of each task and a record of how it ended are kept for 180 days, unless you turn off **Keep results of tasks** in Settings, which deletes them.

If you run a shell command in the chat with `!`, Heldout keeps it with its output as part of the conversation, and deletes both with it.

Saved notes are files on your computer. Those that match go to your model provider with a message you tick them for, with the first message of a chat and when a model searches them. The Orchestrator can save notes itself, which the chat then says. Settings turns off both.

If you join waiting messages into one, a small model writes that message from their text. It runs at the provider of your Orchestrator if a model for this can start there, and otherwise at Anthropic or OpenAI, whichever you are signed in to. The window names the model.

If you change the model of a running chat, the new one gets a briefing by the model before it, or a record of your messages, the last replies and the tasks. If the new model belongs to another provider, that text goes there. The chat shows all of it.

Heldout has no server that takes this text.

Your chats, files, tasks and the output of commands you run with `!` go straight from your computer to the model provider you use (Anthropic, OpenAI or Google), under your own account and their rules. Heldout also asks each installed client for its sign-in and plan limits, so that client contacts its provider even while you chat with another one. While the window is closed, the Orchestrator can go on working on your own Claude, Codex or Antigravity plan. See [what leaves and what stays](account.md#what-leaves-your-computer).

## When you sign in

| What | Why | Kept |
|---|---|---|
| Your email address and the ID of your Google account | To know the account is yours | Until your account is deleted |
| Sign-in times, IP address and the program you used | To run and protect the sign-in | With your account. Supabase's logs name your email address too and can keep a copy longer. Write to me and I will tell you how long |

Heldout asks Google for no name and no picture. Your email address never goes to a model provider.

Heldout never gets your Google password and cannot read your mail or files. It uses Google data only for what this page describes, following the Google API Services User Data Policy, including Limited Use.

If Supabase holds a backup, your data stays in it until that backup expires.

**Legal basis:** I need this to let you sign in. For IP addresses and logs it is my legitimate interest in keeping Heldout safe.

## Who can see it

- **Other Heldout users:** no.
- **Me:** I run the database, so I can technically open what is in it. I do so only to fix a fault, answer your request or follow the law.
- **Supabase** stores accounts for me, under the data agreement in its terms. Write to me to learn the region.
- **Google** handles the sign-in.
- **Vercel** hosts this website and gets your IP address and browser details when you visit.
- **GitHub** delivers downloads and gets your IP address when you download.
- Anyone else only if the law requires it.

## This website

The site sets no cookies and loads no analytics. The docs remember your color theme and open menus in your browser. Your browser's "do not track" signal changes nothing, because nothing here tracks you across sites.

Visitor data at Vercel and GitHub is used to deliver the site and downloads and keep them safe. That is my legitimate interest. They keep it as their own privacy pages say.

## Data in other countries

The companies above work in the United States and elsewhere. Laws there may protect you less than at home. Supabase's data agreement includes the European Commission's standard contract clauses. Write to me for a copy.

## Your rights

You can ask me for a copy of your data, to correct or delete it, to limit or object to its use, or to give it to you in a common file format. Write to the address at the top. I answer within one month and don't charge for it.

Not happy? Tell me at the same address. I confirm complaints within 30 days. In the EU you can also complain to your data protection authority, in the UK to the Information Commission.

Heldout makes no decisions about you by computer alone.

## Age

Heldout accounts are for people of 16 or older. If a younger person has an account, write to me and I will delete it.

## If something goes wrong

If your data leaks, I will tell you and the authorities as the law requires.

## Changes

I change the date at the top and describe the change here. If I want to collect more or use data in a new way, Heldout asks you first.

- **30 December 2026:** You can join waiting messages, for which a small model gets their text. You can also change the model of a running chat, and the new model's provider then gets a briefing or a record of the chat.
- **29 December 2026:** Heldout needs a sign-in with Google, and keeps online only your email address and what the sign-in needs with it. Names, pictures, the default model and reports about failed tasks are deleted from the server, and no version can send such reports any more. Notes are files on your computer now. The first message of a chat can take matching ones along to your model provider, models can search them, and the Orchestrator can save some.
- **27 December 2026:** You can run shell commands in the chat with `!`. Heldout keeps them and their output on your computer, and your model provider gets up to 30,000 characters of each output.
- **25 December 2026:** Heldout keeps the prompt of each task and how it ended for 180 days instead of 30, on your computer only. A switch in Settings turns this off.
