# Changelog

Everything that changed in Peregrine, version by version, newest first.
Each version lists what is **New**, what is **Improved**, what was **Fixed**, and
sometimes a short **Under the hood** list. Numbers like (#12) are the pull requests
the change shipped in.

## 0.3.2 — 6 Dec 2026

### Improved
- `Space` on an attachment opens it in Quick Look inside Peregrine again, the same preview Finder uses. Use `←` and `→` in the preview to step through the conversation's attachments, with the attachment you're on following along, and `Space` or `Esc` to close it. Videos and audio open in their own app, as they did in 0.3.1. If the preview ever misbehaves, turn off "Preview attachments in Quick Look" in Settings → General and `Space` opens every attachment in its own app. (#36)

## 0.3.1 — 6 Dec 2026

### Fixed
- Previewing an attachment with `Space` no longer crashes macOS's Quick Look helper. For now it opens the file in its own app (Preview for PDFs and images); a built-in Quick Look panel is next. (#35)
- In a long conversation, pressing a key that doesn't scroll (`Esc`, `O`, `⇧O`) no longer lets images still loading above push your place: the message you're on stays put. (#35)
- A quick double `↵` on "Move or label…" or "Remind me…" in `⌘K` now always leaves the picker open, even on a busy Mac, instead of picking its first row. (#35)

## 0.3.0 — 6 Dec 2026

Getting through email should feel like a breeze. Focus now walks your mail in an order that makes sense, every finish line feels like one, and the new Insights page (`G` `Y`) shows the time Peregrine has bought back for you.

### New
- Focus's Smart order now works through your mail in sections you can see: what needs you first, then today's mail, this week's, and then your backlog one month at a time. The bar shows which section you're in and how many are left in it. (#34)
- Press `]` in Focus to skip to the next section, or `[` to go back to the previous one. (#34)
- Mail from the same sender, like a run of notifications, now comes one after another in Focus, so you can clear it in a row. (#34)
- When you've handled everything from this week, Focus tells you you're caught up and offers a natural place to stop, or to keep going into the backlog. (#34)
- See the time Peregrine buys back for you: a careful estimate of the minutes and clicks you saved, with "How we count" explaining every number. Everything stays on your Mac. (#34)
- A quiet "Today" line in the sidebar and a "Your week" view show what you've handled and how your inbox is shrinking. (#34)
- Inbox zero, a cleared split, a finished month and a shrinking inbox now each get a calm moment of their own. (#34)
- The inbox shows how many people are waiting on you, with one press to start Focus. (#34)
- Settings → Reading → Progress and celebration lets you tone all of this down or turn it off. (#34)
- Insights (`G Y`): a page of what Peregrine has done for you. The time and clicks it bought back, a year of your mail at a glance, your inbox going down, and how quickly you reply now compared with before Peregrine started counting. Everything is counted on your Mac, and every number explains how it was worked out. (#34)
- Insights shows what was done for you: replies started from answer chips, the facts and phrasing Peregrine caught before you sent, and the new promises it flagged. (#34)
- Insights describes your mail and how you handle it, in a few plain lines with the numbers behind them, and adds a new chapter as you go. You can ask AI to write it up, sending only those numbers. (#34)
- Your records, each with its date: your busiest day, your best run, your lowest inbox. (#34)
- Copy your time bought back as an image with `⌘⇧C`. (#34)

### Improved
- Focus shows your pace and roughly how long is left, and the count and progress bar move as you go. (#34)
- Switching between Smart, Newest and Oldest in Focus keeps your place in each: going back to Smart returns to the conversation you were on in Smart, and an order you haven't opened yet starts at its beginning. (#34)
- The order buttons in the Focus bar change the order for that session only; Focus always opens in the order chosen in Settings. (#34)
- After a short session, Focus leads with what you actually got through: conversations decided, people no longer waiting on you, and the clicks you didn't make. Time saved shows once it's a minute or more, or as your week's total. (#34)
- Getting the inbox under a round number now gets a quiet line in Focus too, where most of a backlog gets cleared. (#34)
- In Newest and Oldest, months read as plain months ("December"), not "Backlog". (#34)
- The inbox's "need you" count goes down the moment you decide something, and checks the server less often while mail is syncing. (#34)
- The sidebar's Today line waits for your first decision of the day instead of showing "0 handled". (#34)
- The reasons shown for each conversation in Focus are now accurate. (#34)
- "Your week" links to the full Insights page. (#34)
- If you still reach for the mouse for something a key does, Insights tells you which key. (#34)

### Fixed
- Smart order in Focus no longer starts in an unexplained month, or jumps to a different one when you switch to Newest or Oldest and back. (#34)
- Smart order no longer changes because you read a conversation, or because an AI summary arrived. (#34)
- Focus no longer says "Automated" or "Cc or list" about mail when it doesn't know. (#34)
- Focus never says "All decided." or "Inbox zero." while conversations are still left: it goes round to any it passed over, and the last card offers the rest. (#34)
- When a change in Focus doesn't go through and is put back, Focus no longer counts it as done. (#34)
- Undoing on the "caught up on this week" card and deciding again shows the card again. (#34)
- Pressing `Z` in Focus brings the conversation back even when it was decided in another order. (#34)
- "Caught up" in Your week now only counts your inbox, not a small split or label you emptied. (#34)
- Fixed "1 conversations" and "1 need you", and a month from last year is now named with its year. (#34)

## 0.2.21 — 6 Dec 2026

### New
- One click sets a good model for each AI job: Settings › AI › Per job › Use recommended models. A fast model does summaries, chips and checks, and a strong model does the writing. Press `Z` right away, or Undo, to put your own choices back. It is also in the command palette as "Use recommended AI models". New setups start with it. "Use my default model" next to it, or choosing a Model, turns it off again. (#33)

### Improved
- Answer chips appear as they arrive instead of all at once at the end, and you can press a chip's number as soon as it shows. A chip that agrees or approves waits until one that holds back or sets a condition is there too. This is the streaming part only: chips are still asked for when you press `⇧S`, so on the strong model the first chip takes a second or two. With "Use recommended models" chips run on the fast model and come sooner. (#33)
- `⇧S` on a conversation whose answer chips are already there no longer asks for them again, and pressing it while they are being prepared, even by the background pass, joins that request instead of starting a second one. (#33)
- Automatic one-line summaries read the newest messages in full and older ones in brief, so they cost less on long conversations. A long newest mail keeps its start and its end, and an earlier question still waiting for you is kept, in full when there is room and as a one-line note when not. (#33)
- Ask your inbox reads at most 16,000 tokens of mail, which about halves its cost. (#33)

### Fixed
- Short AI jobs (automatic summaries, categories, translation, edits) no longer spend time and tokens on hidden reasoning on the Claude API, where the model allows it; answer chips and the reply check do the same on the fast model only. Each job now has its own length limit on the Claude API, with room to think for the jobs that do. (#33)
- Size estimates for what is sent to AI count links, numbers and Devanagari more closely, so mail full of them no longer sends far more than the limit says. They are still estimates; OpenRouter requests are unchanged. (#33)

### Under the hood
- The answer chips reply now gives its language and the chips first and is read as it streams; the fixed chip rules are cached across conversations when chips and chip drafts use different models. (#33)

## 0.2.20 — 6 Dec 2026

### New
- Reading pane: see the conversation beside the list. Turn it on in Settings › General, from the View menu, or with `⌘⇧\`. `J` and `K` move through the list and the conversation beside it follows; `↵` moves into it and `Esc` comes back. Drag the line between them to make the list wider or narrower. (#32)
- `⌘B` shows or hides the sidebar (`⌘\` still works). In the composer `⌘B` is still bold. (#32)

### Improved
- In the reading pane a conversation counts as read after two seconds on screen, so skimming leaves your mail unread. You can change the delay in Settings › Reading. (#32)
- `O` opens a conversation from the list. (#32)
- In focus mode `⌘B` and `⌘\` leave the sidebar alone: it is hidden there, so nothing would seem to happen. (#32)
- Composers keep their buttons on one line in a narrow window: the send keys and the words "Later" and "Remind me" step aside for their icons, and Discard is never cut off. (#32)

### Fixed
- Reminders lists the due time inside each row again, instead of under it where it ran into the next row. (#32)
- `Esc` always closes the Add account window, even right after a quick `Tab`. (#32)

## 0.2.19 — 6 Dec 2026

### Improved
- Snooze and reminders are now one thing: Remind me. Press `H` on any conversation, pick a time, and it comes back to the top of your Inbox then. If it is in your Inbox, it steps out of the way until then. (#31)
- A reminder comes back early if someone writes first, and ends there. Press `Tab` in the picker for "regardless" to have it come back at the time anyway. (#31)
- `H` opens the same picker everywhere, including on conversations you have already sent or archived. (#31)
- `H` on a conversation that already has a reminder changes its time and nothing else: one with a bell in your Inbox stays there. (#31)
- Reminders (`G H`) shows every reminder the same way, with a bell and whether it is "if no reply" or "regardless", and `⌫` removes any of them. (#31)
- `Z` now undoes a reminder you just set, wherever you set it, and puts back the one it replaced. It also puts back a reminder you removed or changed, including in Reminders, and puts a conversation back on Think later if the reminder took it off. (#31)
- In the picker, `Tab` on an existing reminder only switches the mode on screen: `↵` keeps its time with the new mode, and `Esc` leaves it as it was. `⌫` in the empty field removes the reminder. (#31)
- Reminder times read the same everywhere, in the picker, the toast, the bell and the conversation: "Tomorrow 9:00 AM". (#31)
- A conversation back from a reminder says why: "Reminder", "New reply" or "No reply". (#31)
- Typing "snooze" in the command palette still finds Remind me. (#31)

### Fixed
- A conversation can no longer have two reminders at once. (#31)
- `H` on an account without a Snoozed folder now sets a reminder instead of failing. (#31)
- A reminder on mail you only received, like a newsletter, comes back marked "Reminder", not "No reply · sent yesterday". (#31)
- An automatic reply, like an out-of-office, no longer brings a conversation back early. Only a person writing does. (#31)
- After a click on the picker's title, the first `Tab` now switches the mode. (#31)

Your existing snoozes and reminders are all kept and show up as reminders.

## 0.2.18 — 6 Dec 2026

### New
- Press `A` in a conversation to jump to its attachments, then `←` and `→` to move between them. The one Space will preview is marked with a Space key. (#30)
- Quick Look now opens on the attachment you're on and holds the conversation's other downloaded attachments too: use the arrow keys in the preview to step through them. (#30)
- `⌘S` saves the attachment you're on, or every attachment of the message you're reading, and `⇧⌘S` saves every attachment in the conversation, straight to Downloads. A file that is already there is never overwritten. You can pick another folder in Settings → General, and the message that confirms the save has Show in Finder. (#30)
- In the composer, `⇧⌘A` attaches a file and `⌥⌘A` goes to the attachments: preview one with Space before you send it, or remove it with `⌫`. (#30)
- When you forward a message whose files are on earlier messages of the conversation, the composer offers to add them with one click or Enter. They are never added without asking. (#30)

### Improved
- A forward now shows the attachments it carries, and you can remove any of them before sending. (#30)
- Pictures inside a forwarded message stay where they were in the text, instead of arriving as loose `image001.png` files. (#30)
- Space scrolls a long message again, and previews the attachment once it is on screen. `⇧Space` scrolls back up. (#30)
- Attachment names keep their ending, so `…_A.pdf` and `…_B.pdf` are easy to tell apart, and each kind of file has its own icon. Hovering a file says what it is in words, never a technical type. (#30)
- Messages that are folded away show a paperclip when they have attachments. (#30)
- Attachments open as a copy, so an edit you make in Excel or Preview never changes the original in your mail, and a later forward always sends the original. (#30)
- Peregrine asks before opening an attachment that is a program (including Office files with macros and Mac configuration profiles), with Cancel as the default, and macOS then runs its own safety check. (#30)
- Preview copies of attachments are cleaned up every day, and right away for an account you remove. The save folder in Settings must be a full path, like `~/Documents/Mail`. (#30)
- An attachment that is still downloading says so on its chip wherever you started it, and when you're offline you're told at once instead of waiting. (#30)

### Fixed
- Space always previewed the first attachment, even after you had picked another one. (#30)
- Forwarding a message that hadn't finished downloading could send only a one-line preview of it, without its attachments, or fail after you pressed Send. The composer now shows the files downloading, puts the full message in once it arrives, and sends once they are in. If you had already edited the quoted text, your edit is kept and Send asks once before sending the preview. (#30)
- A forward could go over the 25 MB limit and fail only after sending. The composer now shows the total, pictures in the text included, and says before sending. (#30)
- A forwarded attachment could be sent while it was still downloading, cut short. It is now attached only once it has fully arrived. (#30)
- Photos sent as attachments by some Mac and iPhone mail apps were left out of a forward or of the "from earlier messages" offer. They now come along as files. (#30)
- Two different files with the same name on different messages were offered as one. Both are offered now. (#30)
- A forward with many large pictures in its text could make the composer slow. Very large pictures now come along as attachments instead. (#30)
- After clicking a file's Save button, Space saved it again instead of previewing it. (#30)
- If the original message of a forward never downloads, the composer now says so and offers Retry, instead of waiting forever. (#30)
- A message could be sent without a file that had failed to attach, with no warning. Now the first `⌘↵` says which file, and a second sends without it. (#30)
- An invitation's calendar file no longer shows as an attachment next to the invitation card. (#30)

## 0.2.17 — 6 Dec 2026

### New
- The Peregrine logo and name now sit at the bottom of the sidebar. Click it, or press `⌘\`, to collapse the sidebar to its icons, and the logo stays. (#29)
- Press `G` and the sidebar shows the second key for every place you can jump to. (#29)
- Labels from all your accounts are in one Labels list, as a tree you can fold. A label you have in more than one account opens to show each. (#29)
- Click an account to see just that account's inbox. (#29)
- Once you have tabbed into the sidebar, the arrow keys move through it: `←` and `→` fold and unfold, `Esc` takes you back to your mail. (#29)

### Improved
- The sidebar is calmer and grouped. Inbox, Think later and Reminders come first, then Starred, Drafts, Sent and All mail. Trash and Spam are tucked under More, and Scheduled appears only when something is scheduled. (#29)
- Only places that need you show a number. (#29)
- Hovering Think later, Reminders or Scheduled says in a line how each one differs. (#29)
- Accounts are folded away under a short name. Sync marks only appear when something needs you, and a sign-in problem shows at the bottom of the sidebar where you can't miss it. (#29)
- In the collapsed sidebar, More, Labels and each account open a small menu instead of a long column of icons, and accounts show their initial. (#29)
- The sidebar remembers what you had open after a restart, and keeps it while an account is still loading its folders. (#29)
- A sign-in problem is shown in one place: the sidebar when it is open, the bar at the top when it is collapsed, both under the same short account name. (#29)
- A closed Accounts list shows a small dot when one of your accounts is offline or not syncing. (#29)
- The Peregrine logo is a little larger, so it stays crisp on regular screens. (#29)
- Hovering More says what is inside it and the keys that open each one. (#29)

### Fixed
- Nested labels no longer appear under the wrong parent. (#29)
- The key hint shown after `G` now includes Trash and Spam and says Reminders, also with the sidebar collapsed or the window narrow. (#29)
- In the collapsed sidebar, an account that needs you to sign in again now has a Sign in again button in its menu. (#29)
- Menus from the collapsed sidebar no longer run off the bottom of a short window when you open a label inside them; they scroll instead, and close when you tab away. (#29)
- A new account shows its download progress until it has finished, and an empty account no longer looks like it is downloading forever. (#29)

## 0.2.16 — 6 Dec 2026

### Improved
- `⌘↵` on a reply sends it and marks the conversation done right away, moving you to the next one like `E`. `⌘⇧↵` just sends and keeps you where you are. Settings → Compose → Send and mark done swaps the two. The "Mark done after sending" checkbox is gone; the Send button shows both keys. (#28)
- `Z` right after sending takes the message back and brings the conversation back too. (#28)

### Fixed
- Scheduled now lists only mail you scheduled. Messages in their few-second undo window, and messages you already sent, no longer show up there. (#28)
- Peregrine no longer jumps back to the list a few seconds after you send a reply while you're still reading the conversation. (#28)
- If a reply you marked done fails to send while Peregrine is open, the conversation goes back to your inbox, with the error shown (and stays under Scheduled → Needs you). It never moves you off what you're reading. (#28)
- Replying to a conversation that's already archived (from search, All mail or a label) just sends it; it no longer gets moved into your inbox if the send fails or you undo it. (#28)
- `Z` pressed the instant after sending now always takes back the message too, not only the mark done. If it's too late to undo, the conversation stays done. (#28)
- Sending and marking done from Think later moves you on to the next conversation, like `E`. (#28)
- A send moved to a later time with Reschedule now shows in Scheduled. (#28)
- When a scheduled email is held because Peregrine was closed, `E` and `⌘↵` on its prompt now always act on the prompt, even if focus had moved away. `E` can no longer slip through and mark a conversation done. (#28)

## 0.2.15 — 5 Dec 2026

Answer an email with one key: Peregrine suggests the replies you'd actually send, asks at most one question, and writes the whole email in your voice, checked against the conversation.

### New
- Answer chips: under a conversation's summary (`⇧S`) you now get up to four suggested replies that state a decision, not a mood: "Approve PO-4471", "Approve, cap at…", "Ask Sita to release", "Hold, need the GRN". Press `1`–`4` (or click) and the reply opens already written in your style, addressed to the right people, as Reply, Reply all or Forward; review it and send with `⌘↵`. `0` writes your own with the AI bar, and `←` / `→` preview what each chip would say and who it goes to. `↵` is still Reply all. (#27)
- One question, only when needed: if a reply depends on something only you know (an amount, a date, a name), the chip asks one short question and suggests answers found in the conversation or your own earlier mail, each saying where it came from. `↵` takes the highlighted suggestion, `⌘1`–`⌘3` take one at once, or type your own; "Leave blank" leaves a marked blank in the draft. (#27)
- Answer several requests at once: when a mail asks you two or three things, "Answer each" lets you pick a response per request (`↑` / `↓` to move, `←` / `→` or `1`–`4` to choose, `⌫` to leave one out) and `↵` writes one email covering all of them. (#27)
- Checked before you send: every amount, date, name, address and promise in a chip reply is checked against the conversation and your past mail. Anything Peregrine can't back up becomes a marked blank instead of a guess, and a figure that disagrees with the thread is underlined with the right one. `⌘'` jumps to the next blank or flag, `⌥↵` accepts a suggested correction, and `⌘↵` asks once more before sending a draft with a blank left. A line under the draft says what was checked and what it cost. (#27)
- It learns how you answer, on this Mac: Peregrine builds a private memory from your sent mail (how you replied to similar emails, figures you've stated, how you greet and sign off with each person, who usually handles what) and from which chips you pick and how you edit their drafts. Chips are ordered by what you usually do, and can say why ("you approved 6 of 7 like this from Ravi"). None of it is uploaded; Settings › AI › Answer chips shows what it has learned under Learned on this Mac, lets you remove a phrase or accept a style note, and can rebuild or forget it all. (#27)
- Instant replies: the most likely reply is written and checked ahead of time, so picking it (marked with a dot) puts the finished email in the composer at once. You can turn this off in Settings › AI › Answer chips › Prepare the likely reply. (#27)
- Stays quiet when nothing is needed: FYI mail, reports you're only copied on and conversations you answered last show "No reply needed" (or "You replied…") instead of chips. (#27)
- Caution with money: if a mail changes bank details, comes from a look-alike address, or is a first-time sender asking for payment, Peregrine says so above the chips and leads with "Verify by phone first" instead of an approval. (#27)
- Offline or out of AI credit? Chips fall back to your own past replies to that sender, with no request sent. (#27)
- `Esc` from a chip reply keeps it: the chip shows "Draft kept ✓" and the same key reopens it. Typing while a reply is being written stops it and keeps what you typed, and `⌘Z` right after it lands takes the whole draft out. (#27)

### Improved
- Automatic one-line summaries now also carry reply suggestions for conversations that need you, at no extra request. Optionally (off by default) Peregrine can prepare full replies for those conversations in the background, within its own daily limit: turn on Settings › AI › Answer chips › Prepare answers for mail that needs me (it needs Settings › AI › Automatic › Summaries on). (#27)
- Settings › AI › Model › Per job has three new jobs (Answer chips, Chip replies, Checking replies), and Usage lists each of them, including replies written ahead. (#27)

### Under the hood
- Replies are drafted from a cited plan, checked locally in milliseconds, then reviewed by a second model only where the stakes or the check call for it, with at most one repair. Requests share a cached prefix so the later rounds are fast and cheap. Only what a reply needs (the conversation and a few short excerpts of your own earlier mail) goes to your AI provider, and only when you ask. (#27)

## 0.2.14 — 5 Dec 2026

Lock in and get to inbox zero one conversation at a time, and give the mail you need to think about a place of its own.

### New
- Focus mode (`G` `F`, or ⌘K "Focus mode"): the sidebar and list go away and your Inbox (or the split, mailbox or Think later pile you are in) comes one conversation at a time, with its summary and "Action for you" when there is one. Every conversation is one key: `R` reply (the next one opens when it's sent), `E` done, `H` snooze, `T` think later, `J` skip, `K` back. The bar shows how many are left and why this one is where it is ("Person · To you · Waiting on you"). `Z` undoes the last decision and takes you back to it, and `Esc` leaves with the list on the conversation you were reading. (#26)
- Focus puts the mail that needs you first: people before automated mail, mail addressed to you before Cc, conversations waiting on your answer before ones waiting on someone else, then people you've written to before. It is all worked out on your Mac from your own mail; switch to Newest or Oldest first in the focus bar or in Settings › Reading. (#26)
- Think later (`T`): for mail you can't answer yet. It leaves your Inbox and goes on its own pile (`G` `L`, "Think later" in the sidebar, with a count), and nothing moves on the server. `⌥T` lets you pick when it should come back ("tom 9", "next mon"); it also comes back by itself as soon as someone replies. In Think later, `T` sends a conversation back to the Inbox. (#26)
- At the end of a focus session you see what you did ("12 done · 3 replied · 4 to think about"), and `↵` takes you through any you skipped. (#26)

### Improved
- The Inbox's unread count leaves out conversations parked in Think later. (#26)

## 0.2.13 — 5 Dec 2026

Settings, rebuilt: one line per setting, details on hover, and the rare stuff folded away.

### New
- Search Settings: `⌘F` (or `/`) inside Settings finds any setting by name, including ones tucked into a fold, and `↵` takes you to it. (#25)
- `⌘K` now has an entry for every Settings section and for common settings ("Settings: Undo send", "Settings: Time zone", "Settings: Load remote images"). (#25)
- General has a "Collapse sidebar" switch (still `⌘\`). (#25)

### Improved
- Settings is nine sections instead of eleven, each on a key: `⌘1` Accounts, `⌘2` Compose, `⌘3` Reading, `⌘4` Notifications, `⌘5` Time, `⌘6` Shortcuts, `⌘7` AI, `⌘8` General, `⌘9` What's New. `⌘,` reopens the section you were last in. (#25)
- The explanations under every setting are gone. Hover a setting's name (or rest on it with the keyboard) for a one-line description. (#25)
- Settings you rarely touch sit behind a fold (Time words, Exceptions, From rules, Per job, Limits). A dot on a closed fold means something inside is changed from its default. (#25)
- Where things moved: signatures, message font, undo send and snippets are together in Compose; names, aliases, From rules and "Your domains" (was Internal domains) are in Accounts; time zone, working hours and reminders are in Time; theme is in General; the "New email from anywhere" hotkey is in Shortcuts; split editing is under Notifications. (#25)
- Time zone offers every zone and follows your Mac by default. (#25)
- AI settings look and behave like the rest of Settings, and every change confirms with a tick or shows its error next to the setting. (#25)
- From the keyboard: `→` moves from the section list into the settings, `↓` / `↑` move between them (out of text fields too), `←` goes back. `Esc` in a field you edited puts the old value back. (#25)

### Under the hood
- Settings sections are built from a registry, so a feature adds its settings without editing the Settings panel. (#25)

## 0.2.12 — 5 Dec 2026

Get around a long conversation without the mouse, and see every button's shortcut when you hover it.

### New
- Move between the messages of an open conversation from the keyboard: `⌥↓` / `⌥↑` (or `N` / `P`) go to the next / previous message (`↓` / `↑` and `J` / `K` still change conversation), `⌘↑` goes to the top of the conversation and `⌘↓` to the latest message. A collapsed message expands as you land on it, the "N earlier messages" divider opens when you reach it, and the message's header lands at the top of the pane. A thin accent bar marks the message you're on, and `R`, `↵`, `F` and Space (Quick Look) act on that message. (#24)
- `O` expands or collapses the current message and `⇧O` expands every message in the conversation (press again to collapse them back to the usual layout). `⌥`-click on a message header does the same as `⇧O`, like a Finder disclosure triangle. (#24)

### Improved
- Hover any button to see what it does and its shortcut, in Peregrine's own tooltip instead of the grey system one: the keys show as keycaps (`E`, `G` `I`, `⌘↵`) and always match your current bindings, including keys you've changed in Settings › Shortcuts. The first tooltip appears after a short pause and the next ones at once as you move along a toolbar; any key or click hides it, and so does moving onto the text of an email. While you work from the keyboard with the pointer resting, no tooltips pop up under it. (#24)
- Every toolbar, sidebar, composer, AI bar, picker and find-bar button now has a tooltip. A key shows only where pressing it acts on that button's row or message (the list's cursor row, the current message). (#24)

## 0.2.11 — 5 Dec 2026

Type times the way you say them, get reminded when nobody replies, find text inside a conversation, move recipients around, and a Peregrine that behaves like a proper Mac app.

### New
- Natural-language times everywhere you pick one (Snooze, Send later, Remind): "tom 9", "td3p", "later", "2d 3pm gmt", "tom morn sg time", "next fri eve", "in 2w". Time zones and daylight saving are handled, the preview shows their time and yours and points out anything it had to guess, and a time that doesn't make sense says why. (#23)
- Remind me if nobody replies: in the composer, `⌘⇧H` (or `⌥⌘R`) sets a reminder on the email you are writing, "if no reply" or "regardless", with presets from 1 day to 1 week. On a conversation, `H` opens Remind when it already has a reminder or when it is outside the inbox with your message last; for any conversation, `⌘K` "Remind me…". A reply on any of your accounts cancels the reminder, and Peregrine checks for new mail once more before reminding you. Conversations show a bell and a "No reply · sent N days ago" marker. (#23)
- Reminders view (`G` `H`, View › Go to Reminders): everything snoozed and every reminder in one list. It replaces the Snoozed view. (#23)
- `⌘F` finds text inside an open conversation: as you type, ignoring case and accents (Hindi and Nepali text is matched exactly as written), with "3 of 12"; `↵` / `⌘G` go to the next match and `⇧↵` / `⇧⌘G` to the previous one. It searches every message, including collapsed ones, folded quoted text and translations, and opens and scrolls to each match. With no conversation open, `⌘F` goes to mail search. (#23)
- Drag recipients between To, Cc and Bcc (or reorder them within a field), with a ghost chip and a caret showing where it lands; `Esc` or dropping outside cancels. When Cc and Bcc are hidden, the To row offers them as drop targets. (#23)
- Move recipients from the keyboard: `←` at the start of a field selects the last chip, `←` / `→` walk the chips, `⌥⌘T` / `⌥⌘C` / `⌥⌘B` move the selected chip to To / Cc / Bcc, `⌫` removes it and `⌘C` copies its address. `↵`, Space or a right-click opens a chip menu (Move, Copy address, Edit, Remove), and `⌘Z` undoes moves one at a time. (#23)
- Autocomplete shows which address you actually use: when a person has several addresses, the one you emailed most recently comes first with a "Recent" badge, with hints like "You emailed yesterday" and that person's last conversations. (#23)
- A proper Mac menu bar: every menu item runs the same command as its shortcut, shows its keys and greys out when it doesn't apply. `⌘N` starts a new email, and Edit has Find, Find Next and Find Previous. (#23)
- A menu-bar icon with New Email, Check Mail Now, unread in the Inbox, scheduled sends, snoozes and reminders due today, and Settings. The Dock icon's right-click menu has New Email, Open Inbox and Check Mail Now. (#23)
- An optional global hotkey for New Email that works from any app (Settings › General, off by default). (#23)
- Peregrine can be your default mail app: `mailto:` and `peregrine://` links open a composer (never replacing one you already have open), with a "Make default" button in Settings. (#23)
- New-mail notifications have Mark Done, Mark Read and Reply buttons; clicking a notification opens that conversation. (#23)
- Settings › What's New lists what changed in each version, and after an update a one-time "Updated to …" note links to it. (#23)

### Improved
- Send later is more dependable: a reminder set on a scheduled email starts only once the email has actually gone, sends that didn't go out are retried automatically, a send stuck for 30 seconds tells you so, and failures raise a notification when Peregrine isn't in front. (#23)
- Quitting (`⌘Q`, Peregrine › Quit or the menu-bar icon's Quit) warns you once when sends are due in the next day. (#23)
- Settings › Sending has new Scheduling and Reminders options. (#23)
- Check Mail Now from the Dock or the menu-bar icon no longer brings the window to the front. (#23)

### Fixed
- `⌘W` (or the red button) in full screen no longer leaves an empty black full-screen Space: the window leaves full screen first and goes back to full screen when you reopen it. (#23)
- While the "Scheduled send held" prompt is up, nothing opens a new email underneath it (`⌘N`, a `mailto:` link, a notification's Reply), so `⌘↵` always answers the prompt and never sends a different email. (#23)
- Closing the find bar after Edit › Find… while writing a reply puts you back where you were typing, so the next letters can't trigger shortcuts. (#23)
- Edit › Find… while writing a new email no longer opens mail search over it. (#23)

## 0.2.10 — 5 Dec 2026

Sent mail that looks right in every inbox, a calmer reading view, an AI bar you can keep talking to, and summaries that tell you if anything is on you.

### New
- Every summary ends with **Action for you: Yes / Waiting on you / None**, worked out for you specifically (all your addresses, your name in the body or Cc, including in Devanagari). It shows as a badge in the summary and as a marker on one-line summaries in the list. (#22)
- `⇧T` translates a message with AI; Peregrine detects the language on your Mac first and keeps the translation so reopening costs nothing. Translation has its own model choice and its own line in Spend. (#22)
- AI bar v3 (`⌘J`): one card that keeps taking instructions. Ask for a draft, then "warmer", then "cut the second paragraph", round after round; each round is one undo step, and you can keep or discard the lot. (#22)
- Edit the whole email or just a selection in plain words ("change the amount to $4,200 everywhere"); the signature and quoted history are never touched. (#22)
- A small quick bar appears under any text you select in the body, with the same edits; `⌘1`–`⌘4` run Shorten, Lengthen, Fix grammar and Tone. (#22)
- Formatting from the keyboard: `⌘⇧>` / `⌘⇧<` change text size, `⌘⇧X` clears formatting, and an Aa menu has size, bold, italic, underline, lists, link and colour. (#22)
- Pick the default font and size your emails are sent in (Settings). (#22)
- Summaries, one-line summaries and Ask your inbox answers can always be written in English, whatever language the mail is in (a setting). (#22)

### Improved
- Summaries are stored: reopening a conversation shows its summary instantly with no new AI request, even after a restart or a model change. Older ones are marked with an Update button. (#22)
- Shorten and Lengthen work relative to the current text and check the result, so "shorten" really shortens. (#22)
- Reading view: consistent spacing between messages, the "On … wrote:" line folds away with the quote, and translated text uses the same typography. (#22)
- Pasted text is cleaned up so it doesn't bring in odd fonts or large gaps. (#22)

### Fixed
- Big blank gaps in sent mail: text inserted by AI or pasted in came through as paragraphs that Gmail, Apple Mail and Outlook spread out. Sent mail now uses plain lines, has proper gaps before the signature and quote, and quotes like Gmail does. (#22)
- A stray tooltip pill no longer appears in the reading view. (#22)

## 0.2.9 — 4 Dec 2026

Typing never triggers an action by accident: 29 traps found in an app-wide audit, all fixed.

### Improved
- Send now is `⌘↵` with a short arming delay, so a held or bounced key can't send; focus goes back where it was. (#20)
- The "this is late, send anyway?" prompt never steals focus while you type; a quiet Review toast appears instead. (#20)
- Discarding a draft with `⌘⇧⌫` can be undone for 8 seconds with `Z` or Undo, even after other actions. (#20)
- Holding a destructive key (archive, trash and so on) acts once per press; `J`/`K` still repeat. (#20)

### Fixed
- `Tab` in the email body indents lists or inserts a tab; it can never land on Send. (#20)
- A fully typed address is kept exactly as typed unless you deliberately picked a suggestion. (#20)
- A held `⌘↵` or confirmation needs a fresh press, and an edited scheduled send can't go out twice. (#20)
- Typing in Japanese, Chinese or other input methods never triggers shortcuts, including in the time picker and AI tone field. (#20)
- `↵` in the command palette can't carry into the next dialog and always acts on the row you see. (#20)
- Search focus and Back work as expected; no keys leak behind the IMAP password prompt; the Settings shortcut recorder stops listening properly. (#20)
- Focus stays in the composer after closing Send later or the From switcher, or clicking its toolbar. (#20)

### Under the hood
- A value-first product roadmap (docs/ROADMAP.md). (#21)

## 0.2.8 — 4 Dec 2026

The time picker types what you type.

### Improved
- Snooze and Send later presets are now `⌘1`–`⌘N` (digits type into the time field), or `↑`/`↓` and `↵` on an empty field; the `?` sheet has an "In the time picker" section. (#19)
- AI tones are now `⌘1`–`⌘6`; digits type into the describe field. (#19)

### Fixed
- Typing "2w" in Snooze picked preset 2 on the "2" and snoozed the email. In Snooze, Send later and rescheduling, every key now types into the time field with a live preview ("2w → Thu, Dec 17, 10:24 AM"); `↵` uses it only if it makes sense, otherwise the field shakes and nothing happens. (#19)
- The AI bar's tone list had the same trap: typing a digit picked a tone. (#19)

### Under the hood
- Every other picker with a text field (Move, signature, From, palette, search, recipients, split editor, model menus) was checked for the same problem; none had it. (#19)

## 0.2.7 — 4 Dec 2026

Buttons in the conversation, full-width reading, and a composer that copes with huge Cc lists.

### New
- Reply, Reply all and Forward buttons on each open message (older messages reply to that message), and a reply bar under the newest; the header has Done, Snooze, Move, Star and Trash. Each runs the same command as its key, and tooltips show the key. (#18)
- `Space` opens the selected conversation from lists, splits, search and Snoozed. Inside a conversation it still pages down / Quick Looks. (#18)

### Improved
- Conversations use the full window width, like Superhuman, and work with the collapsed sidebar. (#18)
- Long To, Cc and Bcc lists fold to one line with "+N more" and expand when you focus them; the body and caret always stay visible, even replying all to 130 people. (#18)
- The AI bar's text box grows as you type (`↵` writes, `⇧↵` new line, `Esc` closes). The style toggle is replaced by a quiet "Using your writing style" line, switched in Settings › AI. (#18)

### Fixed
- Removing a Cc chip no longer throws the recipient box to the end. (#18)

## 0.2.6 — 3 Dec 2026

A signature library: any signature on any address.

### New
- Saved signatures (Settings › Identities): New, Edit (paste rich text and images), Rename, Duplicate, Delete. Your existing signatures moved in automatically. (#17)
- Each address picks one signature for new emails and one for replies and forwards (replies follow new emails unless you choose otherwise). (#17)
- `⌥⌘S` (or "Change signature…" in the palette) swaps the signature for just this email, as one undo step, without touching your text or the quote. (#17)

### Improved
- Gmail signatures import into the library as "Gmail · address", so a signature from Gmail can sign your Microsoft 365 mail. Your local edits are kept, and a deleted import stays deleted. (#17)

## 0.2.5 — 3 Dec 2026

A sidebar you can fold away.

### New
- `⌘\`, a button at the top of the sidebar, or "Toggle sidebar" in the palette collapses it to a slim rail of mailbox icons with unread counts and account dots; it remembers your choice and opens without a flash. (#16)

## 0.2.4 — 3 Dec 2026

Links and shortcuts work inside messages in the real app.

### Fixed
- Clicking a link in an email did nothing. Web and mailto links now open in your browser or mail app, exactly once, with a plain, `⌘` or middle click; anything else is refused. (#15)
- After clicking into a message, shortcuts stopped working. Keys now always reach Peregrine, drag-selecting text still works, and `⌘C` copies the selected message text. (#15)
- Formatting colours could leak into outgoing mail as broken styles. (#15)
- The name field of a new split wasn't focused. (#15)

### Under the hood
- The shortcut tests now also run in Safari's engine (WebKit), which is what the Mac app uses, so this kind of bug is caught before it ships. (#15)

## 0.2.3 — 3 Dec 2026

No more Keychain prompts after every update.

### Fixed
- Each new build asked for Keychain access 5–6 times, even after Always Allow. Builds are now signed with a stable identity, so the Mac recognises every update as the same app. (#14)

### Under the hood
- Every build is installed straight into /Applications, quitting and reopening Peregrine for you. (#14)

## 0.2.2 — 3 Dec 2026

A different AI model for each job.

### New
- Settings › AI › Model for each job: drafts, editing, summaries, Ask your inbox, the writing-style profile, automatic summaries and automatic categories can each use their own model, with price per million tokens shown and Reset all. (#13)

### Improved
- If a chosen model disappears from the provider, Peregrine falls back to the default with a quiet warning instead of failing. (#13)

## 0.2.1 — 3 Dec 2026

Honest sync status, and every shortcut tested.

### New
- Gmail sync status says what is happening: "Up to date" once your message list has arrived, with "Downloading for offline · N%" shown separately while message bodies download in the background. (#12)

### Improved
- The offline download runs in batches that give way to what you're doing, so it never slows the mail you are reading. (#12)

### Fixed
- 17 shortcut bugs found by a new test of every shortcut in every context, plus 3 `Esc` order bugs. (#12)
- `⇧S` inside an open conversation said "Open a conversation" instead of summarising. (#12)
- `J`, `K`, `E` and `#` now work in Snoozed. (#12)

### Under the hood
- An end-to-end suite presses every shortcut in every context (575 combinations, 100% covered) and must pass before anything ships. (#12)

## 0.2.0 — 3 Dec 2026

Everything feels instant, and Peregrine gets its logo.

### New
- The Peregrine logo: app icon, menu-bar icon, in-app mark. (#12)
- Smart remote images: images load automatically for your own organisation and people you email often, with allow and block lists. (#12)
- The version and build are shown in Settings. (#12)
- Mark as read on open (a setting). (#12)

### Improved
- Switching views (`Tab`, the `G` keys, `Esc`) shows rows the instant you press the key; unread counts change the moment you act, and new mail arriving updates only the rows that changed. (#12)
- Opening a thread is instant: the next and previous conversations are loaded ahead of time in the direction you're moving, opened messages are kept ready, and nothing jumps as it loads. (#12)
- Launch goes straight to your mail with no loading screen. (#12)
- Search has no typing delay; overlays fade in within 40 ms; fewer toasts, now bottom-left; unsubscribe can be undone; mail is checked as soon as you come back to Peregrine after a minute away. (#12)

### Fixed
- The hidden sync spinner kept using CPU while idle. (#12)
- Rows you checked in a long list stay checked after you scroll far away and back. (#12)

## 0.1.0 — 2 Dec 2026

The first build: the whole PRD, from the mail engine to AI.

### New
- Gmail (Google Workspace) and Microsoft 365 accounts with sign-in kept in the Keychain, plus "Other (IMAP/SMTP)" accounts with a password. (#1, #4)
- Sign in again for an account from the sidebar, title bar, palette or Settings; removing an account also removes its drafts, snoozes, reminders and files. (#3)
- A unified inbox and conversation view that update live as mail arrives. (#1)
- Archive, trash, star, move, mute and more, all instant with undo; `⌘A` selects a whole view for any action. (#1, #3)
- Composer with From rules, signatures, attachments (drag, drop or paste), drafts synced to the server, undo send and an outbox that confirms each send really arrived in Sent. (#1, #3)
- A full keyboard map, the `⌘K` command palette, remappable shortcuts and `?` for a sheet of every shortcut. (#1, #10)
- Local search with operators, plus "On the server" results for older mail that isn't on the Mac yet. (#1, #2)
- Split inbox, snooze, follow-up reminders, send later (editing keeps it scheduled), a menu-bar helper and a Dock badge that follows your splits. (#1, #3)
- AI with OpenRouter or the Claude API: `⌘J` to draft or edit, `⇧S` to summarise, `⇧A` to ask your inbox with citations to the source threads. (#1, #2, #3)
- Write in my voice: drafts use your writing-style profile and examples of your own sent mail. (#10)
- Each account has its own AI switch; an account added while automatic AI is on starts with AI off. (#4)
- Optional automatic AI (off by default): one-line summaries of long threads in the list, and AI categories you can split on, with daily caps. (#4)
- AI spend in Settings › AI: today, this month and all time, by feature and model. (#11)
- Gmail signatures and send-as aliases imported automatically. (#10)
- Calendar invitations shown in the message, remote images on request, Quick Look attachments, one-key unsubscribe, notifications. (#1, #3)
- Launch at login (Settings › General, off by default) and an offline-mail window setting. (#2, #3)
- A quiet sync indicator bottom-right, with offline and retry. (#11)

### Improved
- Select-all and bulk actions on thousands of threads finish in about 20 ms. (#11)
- The mail engine syncs what you're looking at first, headers before bodies, with no start delay. (#11)
- AI screens decluttered: no model badges or token counters outside Settings. (#11)

### Fixed
- Saving or sending a draft failed on real Gmail. (#9)

### Under the hood
- Mailspring's sync engine built from source, pinned and patched; outgoing mail says "Peregrine", not "Mailspring", and nothing depends on Mailspring's servers. (#1, #2)
- Image loading and unsubscribe links can't be tricked into reaching your local network. (#2)
- A release Peregrine.app with the engine inside, and a debug mode that writes logs to ~/Library/Logs/Peregrine. (#6, #8)
- Speed budgets run as tests on a 100,000-thread mailbox. (#1)
