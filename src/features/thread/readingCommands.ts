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
  { id: "attachment.quicklook", title: "Quick Look attachment", keys: ["space"], group: "Conversation" },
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
