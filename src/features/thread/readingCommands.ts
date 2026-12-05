// Reading shortcuts (READ-3/4/6, ACT-6). Defined here (not keys.ts) so the reading feature owns
// them; the palette lists them like every other keymap command.
import { keymap, type CommandDef } from "../../lib/keys";

export const READING_COMMANDS: CommandDef[] = [
  { id: "thread.loadImages", title: "Load images in this conversation", keys: ["shift+i"], group: "Conversation" },
  { id: "thread.alwaysImages", title: "Always load images from this sender", group: "Conversation" },
  { id: "thread.neverImages", title: "Never load images from this sender", group: "Conversation" },
  { id: "thread.unsubscribe", title: "Unsubscribe", keys: ["shift+u"], group: "Conversation" },
  { id: "thread.mute", title: "Mute conversation", keys: ["m"], group: "Triage" },
  { id: "thread.unmute", title: "Unmute conversation", group: "Triage" },
  // Attachments (docs/attachments.md §3.2): A goes to the attachments (again: the next one),
  // ← / → move between them while one has focus (answer chips keep the arrows otherwise), Space
  // previews the focused one, else the marked one when it is on screen, else pages down.
  { id: "attachment.focus", title: "Go to attachments", keys: ["a"], group: "Conversation" },
  { id: "attachment.next", title: "Next attachment", keys: ["right"], group: "Conversation", repeat: true },
  { id: "attachment.prev", title: "Previous attachment", keys: ["left"], group: "Conversation", repeat: true },
  { id: "attachment.quicklook", title: "Quick Look attachment", keys: ["space"], group: "Conversation" },
  { id: "attachment.open", title: "Open attachment", group: "Conversation" },
  { id: "attachment.save", title: "Save attachment", keys: ["mod+s"], group: "Conversation" },
  { id: "attachment.saveAll", title: "Save all attachments", keys: ["mod+shift+s"], group: "Conversation" },
  { id: "attachment.saveAs", title: "Save attachment as…", group: "Conversation" },
  // After Quick Look on Space: with no attachment to preview, Space pages the conversation, and
  // a held Space keeps paging (Quick Look itself acts once per press).
  { id: "thread.pageDown", title: "Page down", keys: ["space"], group: "Conversation", repeat: true },
  { id: "thread.pageUp", title: "Page up", keys: ["shift+space"], group: "Conversation", repeat: true },
  // Inside the open conversation (messageNav.ts). ↑/↓ and J/K move between conversations;
  // ⌥ + the arrows move between the messages of this one (or N / P, single keys like Gmail's
  // and Superhuman's), ⌘↑ / ⌘↓ to its first / latest (the Mac's top / bottom of a document).
  // O and ⇧O open or close one / all (Gmail's keys).
  { id: "thread.nextMessage", title: "Next message", keys: ["alt+down", "n"], group: "Conversation", repeat: true },
  { id: "thread.prevMessage", title: "Previous message", keys: ["alt+up", "p"], group: "Conversation", repeat: true },
  { id: "thread.firstMessage", title: "First message", keys: ["mod+up"], group: "Conversation" },
  { id: "thread.lastMessage", title: "Latest message", keys: ["mod+down"], group: "Conversation" },
  { id: "thread.toggleMessage", title: "Expand or collapse message", keys: ["o"], group: "Conversation" },
  { id: "thread.toggleAll", title: "Expand or collapse all messages", keys: ["shift+o"], group: "Conversation" },
];

let defined = false;
export function defineReadingCommands(): void {
  if (defined) return;
  defined = true;
  for (const c of READING_COMMANDS) keymap.define(c);
}
defineReadingCommands();

import { installSnippets } from "./snippets";
installSnippets();
