// Small line-icon set, 16 px grid, 1.5 px stroke, currentColor.

import type { ReactNode } from "react";
import type { Role } from "../lib/api";
import { IconBell, IconScheduled } from "../features/snooze/icons";

type P = { size?: number; className?: string };

const Svg = ({ size = 16, className, children }: P & { children: ReactNode }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {children}
  </svg>
);

/** Think later: a lamp, for mail that needs thought (docs/focus-mode.md §5). */
export const IconThinkLater = (p: P) => (
  <Svg {...p}>
    <path d="M5.6 10.4A4.2 4.2 0 1 1 10.4 10.4c-.5.4-.8 1-.8 1.6v.3H6.4V12c0-.6-.3-1.2-.8-1.6Z" />
    <path d="M6.6 14h2.8" />
  </Svg>
);
export const IconInbox = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 9.5 4.2 3.6c.1-.4.5-.6.9-.6h5.8c.4 0 .8.2.9.6l1.7 5.9" />
    <path d="M2.5 9.5V12c0 .6.4 1 1 1h9c.6 0 1-.4 1-1V9.5h-3.2a2.3 2.3 0 0 1-4.6 0H2.5Z" />
  </Svg>
);
export const IconStar = ({ filled, ...p }: P & { filled?: boolean }) => (
  <Svg {...p}>
    <path
      d="m8 2.4 1.7 3.5 3.8.5-2.8 2.7.7 3.8L8 11.1l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5Z"
      fill={filled ? "currentColor" : "none"}
    />
  </Svg>
);
export const IconSent = (p: P) => (
  <Svg {...p}>
    <path d="M13.5 2.5 2.5 7l4.3 1.9L8.8 13.5Z" />
    <path d="m13.5 2.5-6.7 6.4" />
  </Svg>
);
export const IconDraft = (p: P) => (
  <Svg {...p}>
    <path d="M10.4 2.9 13 5.5l-7 7H3.5V10Z" />
    <path d="m9 4.3 2.6 2.6" />
  </Svg>
);
export const IconAll = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="6" width="11" height="7.5" rx="1" />
    <path d="M4 4h8M5.5 2.5h5" />
  </Svg>
);
export const IconTrash = (p: P) => (
  <Svg {...p}>
    <path d="M2.8 4.2h10.4M6.2 4.2V2.8h3.6v1.4M4 4.2l.6 8.6c0 .4.4.7.8.7h5.2c.4 0 .8-.3.8-.7l.6-8.6" />
  </Svg>
);
export const IconSpam = (p: P) => (
  <Svg {...p}>
    <path d="M5.5 2.5h5l3 3v5l-3 3h-5l-3-3v-5Z" />
    <path d="M8 5.2v3.3M8 10.8v.1" />
  </Svg>
);
export const IconFolder = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 4.5c0-.6.4-1 1-1h3l1.5 1.5h4.5c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1Z" />
  </Svg>
);
export const IconLabel = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 3.5v4l6 6 5-5-6-6h-4c-.6 0-1 .4-1 1Z" />
    <circle cx="5.3" cy="5.3" r=".8" />
  </Svg>
);
export const IconClip = (p: P) => (
  <Svg {...p}>
    <path d="m12.6 7.6-4.8 4.8a3 3 0 0 1-4.2-4.2l5-5a2 2 0 0 1 2.8 2.8l-4.9 4.9a1 1 0 0 1-1.4-1.4l4.4-4.4" />
  </Svg>
);
export const IconChevron = ({ open, ...p }: P & { open?: boolean }) => (
  <Svg {...p}>
    <path d={open ? "m4.5 6.5 3.5 3.5 3.5-3.5" : "m6.5 4.5 3.5 3.5-3.5 3.5"} />
  </Svg>
);
export const IconBack = (p: P) => (
  <Svg {...p}>
    <path d="M9.5 3.5 5 8l4.5 4.5" />
  </Svg>
);
export const IconPlus = (p: P) => (
  <Svg {...p}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);
export const IconShield = (p: P) => (
  <Svg {...p}>
    <path d="M8 2.2 3 4v4c0 3 2.2 5 5 5.8 2.8-.8 5-2.8 5-5.8V4Z" />
    <path d="m6.2 8 1.3 1.3 2.4-2.5" />
  </Svg>
);
export const IconFile = (p: P) => (
  <Svg {...p}>
    <path d="M4 2.5h5l3 3v8H4Z" />
    <path d="M9 2.5v3h3" />
  </Svg>
);

export const IconCheck = (p: P) => (
  <Svg {...p}>
    <path d="m3.5 8.5 3 3 6-7" />
  </Svg>
);
export const IconEnvelope = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="3.5" width="11" height="9" rx="1.2" />
    <path d="m3 4.5 5 4 5-4" />
  </Svg>
);
export const IconPaperclip = IconClip;
export const IconBold = (p: P) => (
  <Svg {...p}>
    <path d="M5 3h3.6a2.4 2.4 0 0 1 0 4.8H5Zm0 4.8h4.2a2.6 2.6 0 0 1 0 5.2H5Z" strokeWidth={1.7} />
  </Svg>
);
export const IconItalic = (p: P) => (
  <Svg {...p}>
    <path d="M7 3h5M4 13h5M9.5 3l-3 10" />
  </Svg>
);
export const IconUnderline = (p: P) => (
  <Svg {...p}>
    <path d="M5 3v4.5a3 3 0 0 0 6 0V3M4 13.5h8" />
  </Svg>
);
export const IconListBullet = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4.5h7M6.5 8h7M6.5 11.5h7" />
    <circle cx="3.3" cy="4.5" r=".6" fill="currentColor" />
    <circle cx="3.3" cy="8" r=".6" fill="currentColor" />
    <circle cx="3.3" cy="11.5" r=".6" fill="currentColor" />
  </Svg>
);
export const IconListNumber = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4.5h7M6.5 8h7M6.5 11.5h7" />
    <path d="M2.6 3.4 3.5 3v3M2.5 9.4c.2-.6 1.6-.7 1.6.1 0 .6-1.6 1.2-1.6 2h1.7" strokeWidth={1.1} />
  </Svg>
);
export const IconQuote = (p: P) => (
  <Svg {...p}>
    <path d="M3.5 3.5v9M6.5 5.5h6M6.5 8h6M6.5 10.5h4" />
  </Svg>
);
export const IconLink = (p: P) => (
  <Svg {...p}>
    <path d="M7 9a2.5 2.5 0 0 0 3.6.2l2-2a2.5 2.5 0 0 0-3.6-3.6l-.8.8" />
    <path d="M9 7a2.5 2.5 0 0 0-3.6-.2l-2 2A2.5 2.5 0 0 0 7 12.4l.8-.8" />
  </Svg>
);
export const IconClose = (p: P) => (
  <Svg {...p}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Svg>
);
export const IconWarn = (p: P) => (
  <Svg {...p}>
    <path d="M8 2.8 14 13H2Z" />
    <path d="M8 6.6v3M8 11.4v.1" />
  </Svg>
);
export const IconReply = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4 3 7.5 6.5 11" />
    <path d="M3 7.5h6.5a3.5 3.5 0 0 1 3.5 3.5v1" />
  </Svg>
);
export const IconReplyAll = (p: P) => (
  <Svg {...p}>
    <path d="M7.5 4 4 7.5 7.5 11" />
    <path d="M4.5 4 1 7.5 4.5 11" />
    <path d="M4 7.5h6a3.5 3.5 0 0 1 3.5 3.5v1" />
  </Svg>
);
export const IconForward = (p: P) => (
  <Svg {...p}>
    <path d="M9.5 4 13 7.5 9.5 11" />
    <path d="M13 7.5H6.5A3.5 3.5 0 0 0 3 11v1" />
  </Svg>
);

/** More (a fold of rarely used views). */
export const IconMore = (p: P) => (
  <Svg {...p}>
    <path d="M3.6 8h.1M8 8h.1M12.4 8h.1" strokeWidth={2.2} />
  </Svg>
);

/** Sidebar toggle: a window with its left pane (filled when collapsed = "show the sidebar"). */
export const IconSidebar = ({ collapsed, ...p }: P & { collapsed?: boolean }) => (
  <Svg {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.6" />
    <path d="M6.2 3v10" />
    {!collapsed && <path d="M3.8 5.6h0.8M3.8 7.6h0.8" />}
  </Svg>
);

export function RoleIcon({ role, ...p }: P & { role: Role | string | null }) {
  switch (role) {
    case "inbox": return <IconInbox {...p} />;
    case "starred": return <IconStar {...p} />;
    case "sent": return <IconSent {...p} />;
    case "drafts": return <IconDraft {...p} />;
    case "all":
    case "archive": return <IconAll {...p} />;
    case "trash": return <IconTrash {...p} />;
    case "spam": return <IconSpam {...p} />;
    case "label": return <IconLabel {...p} />;
    case "snoozed": return <IconBell size={p.size ?? 16} className={p.className} />; // Reminders: the bell, like every reminder marker
    case "thinklater": return <IconThinkLater {...p} />;
    case "scheduled": return <IconScheduled {...p} />;
    default: return <IconFolder {...p} />;
  }
}

/** Peregrine mark: a stooping falcon reduced to two strokes. */
/** The Peregrine mark (assets/brand/svg/peregrine-mark-currentcolor.svg). Drawn in the
 *  surrounding text colour, so it follows light and dark themes. `size` is the height. */
const MARK_D =
  "M 3025.1 3285.6 L 3025.1 330.8 L 536.8 330.8 C 538.1 340.7 548.9 342.9 555.9 347.2 C 573.5 357.5 693.6 427.9 702 427.9 L 2927.9 427.9 L 2927.9 3188.4 L 938.5 3188.4 L 1147.5 2730 L 1459.4 2632.2 C 1521.7 2683.3 1522.8 2801 1456.4 2847.7 C 1421.3 2872.5 1356.5 2877.4 1367 2819.9 L 1411 2812 L 1437.5 2715.4 C 1378.4 2693.8 1337 2730 1311.1 2779.9 L 1275.5 2741 C 1264.4 2781.5 1267.1 2882.8 1292 2915.7 C 1303.8 2931.7 1392.9 2955.7 1414.5 2955.1 C 1429.4 2954.6 1462.3 2944.9 1476.4 2938.7 C 1493.4 2931.1 1516 2907.4 1526.3 2904.4 C 1547.4 2898.4 1578.4 2905.5 1602.2 2902.5 C 1724.2 2886.8 1814.5 2708.1 1750.4 2606.3 L 1712.9 2546.6 C 2038.2 2449.4 2313.1 2272 2456.2 1954.8 C 2492.6 1874.6 2506.1 1797.9 2565.5 1727.2 C 2615 1668.3 2643.6 1672.9 2716.7 1659.4 C 2727 1662.7 2729.7 1685.3 2731.9 1696.4 C 2734.6 1709.9 2733.8 1723.4 2733.8 1736.9 C 2823.4 1672.9 2829.1 1539.8 2753.2 1461.5 C 2735.6 1443.2 2694.1 1425.1 2681.9 1409.7 C 2646.8 1365.7 2662.2 1342.4 2595.8 1301.4 C 2459.7 1217.4 2265.8 1215.8 2120.3 1275.5 C 2010.7 1320.3 1918.6 1416.4 1792.3 1418.3 L 1460.7 933.1 C 1059.5 671.2 514.4 501.7 190.6 142.6 C 149.3 96.7 115.6 43.2 71 0 C 42.9 150.4 45.3 313.1 121.8 445 L 239.5 648 C 166.1 612.6 92.1 555.7 18.9 522.2 C 13.5 519.8 2.7 513.8 0 521.6 C 43.5 716.3 124.2 890.7 275.1 1024.1 C 473 1198.8 779 1270.4 1002.2 1405.1 C 1053.8 1436.1 1097.8 1478 1134 1526 L 593.7 1347 C 548.6 1319.8 497.9 1290.9 460.1 1253.9 C 435.5 1229.6 411.5 1183.1 391.2 1167.2 C 355.1 1139.1 284.6 1130.5 249.5 1095.1 C 240.8 1099.2 248.9 1112.9 251.4 1119.2 C 397.4 1488.8 784.1 1488.2 1094.9 1617 C 1152.9 1641.1 1196.6 1673.2 1237.4 1720.7 C 996.6 1695.3 757.1 1648.1 550.5 1516.6 L 796.8 1830.6 C 865.4 1918.1 951.2 1988.3 1056 2031.5 C 1070.3 2037.4 1165.9 2064.4 1165.9 2070.4 C 1076.5 2156.5 1016.8 2266.9 938.8 2361.4 C 681.8 2493.7 430.4 2638.4 167.4 2760.8 L 167.4 1079.2 L 70.2 939.9 L 70.2 3285.6 Z M 472.8 3077.7 C 617.8 2956.8 759.9 2829.5 874.3 2679.2 L 945.5 2585.5 C 787.9 2709.4 595.9 2793.7 391.5 2786.4 C 383.7 2786.1 367.2 2791.3 368.8 2779.9 C 636.9 2641.9 909.6 2507.2 1165.9 2349 C 1138 2341.2 1104 2370.6 1078.4 2378.2 C 1069.5 2380.9 1067 2377.6 1068.9 2368.7 C 1139.1 2263.9 1211.5 2158.1 1306.8 2074.9 C 1492.8 2065.5 1670.8 1948.6 1742.9 1775.5 C 1677.5 1834.4 1601.9 1911.1 1507.1 1871.9 C 1356.2 1809.8 1205.5 1418.3 1132.7 1267.9 C 1121 1243.6 1087.3 1194.8 1081.9 1176.1 C 1079.2 1166.9 1082.4 1164.8 1091.3 1166.7 C 1218.8 1236.3 1359.7 1303.8 1438.3 1432.1 C 1450.4 1433.4 1444 1418.6 1441.8 1412.4 C 1400.5 1299.2 1294.7 1191.5 1193.9 1128.9 C 1001.4 1008.7 776.5 913.4 578.6 798.1 C 380.7 682.8 237.6 509.5 181.2 285.1 C 260 359.4 342.9 430.1 434.4 488.7 C 736.3 681.8 1083 829.4 1389.7 1017.4 C 1587.5 1278.9 1723.3 1625.1 2059.9 1736.5 L 1933.7 1613.5 L 1865.7 1519.6 C 1863.8 1505.8 1868.1 1512 1874.9 1509.3 C 1912.4 1495.3 1958.3 1490.7 1992.3 1464.8 C 2003.1 1524.7 2019.9 1581.4 2070.1 1620.3 L 2083.1 1542.8 C 2089.8 1502.4 2132.5 1469.6 2174.3 1465.3 C 2245.1 1457.7 2229.7 1494.7 2258.3 1535.8 C 2270.4 1553.3 2292.6 1567.9 2306.3 1584.9 C 2256.4 1628.6 2177.3 1684 2183.5 1759 C 2188.3 1816.3 2243.7 1820.3 2283.9 1847.6 C 2293.4 1848.7 2294.7 1842.8 2298.5 1836.3 C 2312.8 1812.8 2323.1 1781.2 2340.1 1754.7 C 2370.3 1707.8 2429.2 1665.6 2449.4 1635.4 C 2456.7 1624.6 2457.5 1607.3 2468.6 1591.4 C 2497.2 1550.6 2545.3 1547.9 2565.8 1526.6 C 2582.3 1509.6 2590.7 1449.9 2637.1 1461.5 C 2690.8 1475 2748.3 1550.6 2740.8 1607.9 C 2662.2 1550.9 2561.5 1559 2481.6 1607.9 C 2480.2 1619.5 2496.2 1614.3 2503.4 1613.5 C 2529.1 1611.1 2555.2 1600.9 2582 1607.9 L 2630.6 1620.5 C 2569.1 1617.6 2513.7 1665.1 2475.4 1708.3 C 2397.3 1795.8 2369.2 1910.5 2309.3 2008.8 C 2167.8 2241 1929.7 2376 1671.6 2443.5 L 1725 2341.4 C 1856 2301.8 1980.7 2237.2 2080.1 2142.2 C 2092.2 2130.3 2140 2081.9 2144.6 2070.6 C 2145.8 2067.7 2146.2 2059.8 2141.4 2060.9 C 2029 2157.3 1894.3 2219.1 1749.3 2248.8 C 1758.8 2184 1753.1 2118.4 1739.6 2054.4 L 1706.9 2183.8 C 1647.4 2419.4 1443.4 2550.4 1211.5 2598.8 C 1270.1 2476.4 1316.2 2333.9 1436.1 2256.4 C 1450.7 2246.9 1506.9 2225.7 1509.6 2222.6 C 1513.7 2217.9 1513.9 2208.9 1501.5 2211 C 1380.2 2231.8 1266.6 2289.1 1197.2 2393 C 1161 2447 1095.1 2623.3 1066 2650.6 C 1034.6 2679.5 962 2702.4 919.6 2744 C 885.3 2777.5 863.2 2827.2 832.4 2864.2 C 747.4 2966.2 599.9 3044.8 472.8 3077.7 Z M 581 1087.6 C 503 1048.4 423.4 1012.8 356.4 955.8 C 276.5 887.8 202.5 793 168.5 693.4 L 818.4 1050.8 C 913 1102.9 980.6 1196.3 1023.5 1295.8 C 876.5 1226 726.5 1160.7 581 1087.6 Z M 2549.6 1445.3 C 2507.8 1417.2 2468.1 1385.4 2421.1 1366.2 C 2401.7 1358.1 2333.1 1334.9 2316.3 1334.9 L 2202.9 1334.9 L 2259.6 1317.1 C 2346.1 1289.9 2471 1313.8 2550.7 1359.7 C 2610.4 1394 2612.2 1412.1 2549.6 1445.3 Z M 2381.7 1535.2 C 2311.7 1524.4 2286.1 1407 2371.4 1412.6 C 2365.2 1437.5 2348.2 1435.9 2352.2 1467.2 C 2361.7 1539.5 2469.7 1525.2 2462.4 1451.5 L 2501 1487.2 C 2467.3 1525.8 2434.6 1543.6 2381.7 1535.2 Z M 2650.1 1503.4 C 2633 1495.5 2587.4 1512.5 2591.7 1532.2 C 2596.9 1556.5 2660.6 1532.8 2650.1 1503.4 Z M 890.7 1775.2 C 885.6 1768.8 878 1766.9 881 1755.8 C 1013 1796 1154.5 1802 1291.1 1822 C 1331.9 1861.1 1364.8 1915.3 1418.8 1937.5 C 1417.9 1947 1409.1 1947.5 1402.4 1949.9 C 1223.1 2015.5 1003.6 1918.6 890.7 1775.2 Z M 1613.2 2656.8 L 1581.4 2663 L 1554.9 2598.5 C 1603.5 2579.3 1632.4 2577.1 1660 2626.3 C 1698.3 2694.3 1667.2 2797.2 1587.3 2812.3 Z M 862.1 2950.8 C 860.8 2910.6 959.9 2794 1004.1 2779.9 L 881.3 3038.6 C 883.7 3010.3 862.9 2976.3 862.1 2950.8 Z M 167.4 2877.1 C 231.7 2877.1 296.1 2908.9 359.4 2897.1 C 418.8 2886 479.2 2894.4 537.6 2877.1 L 167.4 3175.2 Z M 534.3 3188.4 C 533 3188.4 508.9 3182.2 511.6 3175.5 C 605.6 3152.8 693.9 3105.3 774.1 3052.3 L 822.7 3188.4 Z";
export const Mark = ({ size = 18, title, color = "var(--ink)" }: { size?: number; title?: string; color?: string }) => (
  <svg
    height={size}
    width={(size * 3025.1) / 3285.6}
    viewBox="0 0 3025.1 3285.6"
    role={title ? "img" : undefined}
    aria-hidden={title ? undefined : true}
    aria-label={title}
    style={{ color, display: "block" }}
  >
    <path fill="currentColor" d={MARK_D} />
  </svg>
);
