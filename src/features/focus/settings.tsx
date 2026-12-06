// Settings › Reading › Focus mode (docs/focus-mode.md §6): the order focus walks a view in. Also
// switchable from the focus bar itself.

import { registerSettingsGroup } from "../settings/registry";
import { Row, Segmented, useSetting } from "../settings/ui";
import type { FocusOrder } from "./api";

registerSettingsGroup({
  id: "reading.focus",
  section: "reading",
  order: 40,
  title: "Focus mode",
  rows: [
    {
      id: "reading.focusOrder",
      label: "Focus order",
      tip: "Smart: who is waiting on you first, then today’s and this week’s mail, then the backlog month by month.",
      keywords: ["focus mode", "lock in", "inbox zero", "order", "priority"],
      keys: ["focus.order"],
      palette: true,
    },
  ],
  render: () => <FocusSettings />,
});

function FocusSettings() {
  const order = useSetting("focus.order");
  return (
    <Row id="reading.focusOrder" state={order.state} cmd="focus.toggle">
      <Segmented<FocusOrder>
        label="Focus order"
        value={order.value}
        onChange={(v) => void order.set(v)}
        options={[
          { value: "smart", label: "Smart" },
          { value: "newest", label: "Newest first" },
          { value: "oldest", label: "Oldest first" },
        ]}
      />
    </Row>
  );
}
