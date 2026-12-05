// What a section can ask of the Settings shell (set while the panel is open): open Add account,
// or close Settings (the split editor opens in its place).
export const shellCallbacks: { addAccount: () => void; close: () => void } = { addAccount: () => {}, close: () => {} };
