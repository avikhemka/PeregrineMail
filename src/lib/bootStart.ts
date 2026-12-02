// B4: main.tsx's first import. ES modules evaluate in import order, so this sends `bootstrap`
// before the app's own modules evaluate (src/lib/boot.ts).
import { startBoot } from "./boot";

void startBoot();
