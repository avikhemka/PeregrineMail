// The parser options from Settings → Scheduling (`when.*`), for every time picker.

import type { WhenOptions } from "../../lib/when";
import { getSetting } from "../settings/store";

export function whenOptions(): WhenOptions {
  const zone = getSetting("when.homeZone");
  return {
    morning: getSetting("when.morning"),
    afternoon: getSetting("when.afternoon"),
    evening: getSetting("when.evening"),
    night: getSetting("when.night"),
    workStart: getSetting("when.workStart"),
    workEnd: getSetting("when.workEnd"),
    laterHours: getSetting("when.laterHours"),
    laterStepMinutes: getSetting("when.laterStepMinutes"),
    laterLimit: getSetting("when.laterLimit"),
    dateOrder: getSetting("when.dateOrder"),
    weekStart: getSetting("when.weekStart"),
    weekendDay: getSetting("when.weekendDay"),
    weekendTime: getSetting("when.weekendTime"),
    ...(zone ? { homeZone: zone } : {}),
  };
}
