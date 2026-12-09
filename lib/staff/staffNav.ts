// The staff header's navigation, per surface (lib/staff/surfaceRules.ts).
//
//   POS          Live orders · Orders · Settle · New order · Tables — what the
//                counter does all day — and (Ritual passes,) Cash, Expenses,
//                (Cash in / out,) Attendance, Leave, (Stock,) Menu and Settings
//                under "More".
//   staff site   Live orders · Orders · Settle, plus New order and Tables only when
//                taking orders on the staff website is switched on; the
//                back-office pages under "More".
//
// It used to be one row of eight tabs plus six controls, which overflowed on
// a counter tablet. Pure (flags passed in) so each surface's nav is tested.

import { SETTINGS_ROOT } from '@/lib/staff/settingsNav';
import type { StaffSurface } from '@/lib/staff/surfaceRules';

export interface StaffTab {
  href: string;
  label: string;
}

export interface StaffNavInput {
  surface: StaffSurface;
  canTakeOrders: boolean;
  /** NEXT_PUBLIC flags (lib/flags.ts). */
  staffPos: boolean;
  attendance: boolean;
  /** Inventory (docs/INVENTORY-SPEC.md); optional so older callers read off. */
  inventory?: boolean;
  /** Manager or owner: sees Cash in / out. Display only — the page and API re-check. */
  canManageCash?: boolean;
  /**
   * HIOC Ritual (docs/COFFEE-PASS-SPEC.md): NEXT_PUBLIC_FLAG_COFFEE_PASS. Optional
   * so older callers read off. Selling a pass is taking an order (CP-D20), so the
   * entry also needs `canTakeOrders`.
   */
  coffeePass?: boolean;
  /** Staff Pool (docs/STAFF-POOL-SPEC.md): NEXT_PUBLIC_FLAG_STAFF_POOL; optional, read off when absent. */
  staffPool?: boolean;
}

export interface StaffNav {
  primary: StaffTab[];
  /** Under the "More" menu. */
  more: StaffTab[];
  /** Extra links in the account menu. */
  account: StaffTab[];
}

const LIVE: StaffTab = { href: '/staff', label: 'Live orders' };
const ORDERS: StaffTab = { href: '/staff/orders', label: 'Orders' };
const SETTLE: StaffTab = { href: '/staff/settle', label: 'Settle' };
const NEW_ORDER: StaffTab = { href: '/staff/orders/new', label: 'New order' };
const TABLES: StaffTab = { href: '/staff/tables', label: 'Tables' };
const MENU: StaffTab = { href: '/staff/menu', label: 'Menu' };
const SETTINGS: StaffTab = { href: SETTINGS_ROOT, label: 'Settings' };
const STOCK: StaffTab = { href: '/staff/inventory', label: 'Stock' };
const CASH: StaffTab = { href: '/staff/cash', label: 'Cash' };
const EXPENSES: StaffTab = { href: '/staff/expenses', label: 'Expenses' };
const RITUAL_PASSES: StaffTab = { href: '/staff/passes', label: 'Ritual passes' };
const CASH_MOVEMENTS: StaffTab = { href: '/staff/cash-movements', label: 'Cash in / out' };

/** The occasional pages both surfaces keep under "More". */
function backOffice(input: StaffNavInput): StaffTab[] {
  return [
    // HIOC Ritual: sell a prepaid plan, see what a customer holds. A counter job
    // rather than back office, so it leads the menu; visible to anyone who can
    // take orders (the sell and manage permissions are checked on the page and
    // by the API).
    ...(input.coffeePass && input.canTakeOrders ? [RITUAL_PASSES] : []),
    // OPS-2: cash drawer day-open/close by denomination. Expenses (any staffer)
    // and the manager-only cash in / out are their own pages next to it.
    ...(input.staffPos ? [CASH, EXPENSES, ...(input.canManageCash ? [CASH_MOVEMENTS] : [])] : []),
    // ATT-1 / LEAVE-3: their own flag — dark until the geofence is tuned.
    ...(input.attendance
      ? [
          { href: '/staff/attendance', label: 'Attendance' },
          { href: '/staff/leave', label: 'Leave' },
        ]
      : []),
    // Staff Pool: their own balance and emergency withdrawals.
    ...(input.staffPool ? [{ href: '/staff/pool', label: 'My pool' }] : []),
    // Inventory (docs/INVENTORY-SPEC.md): requests, verifying deliveries at
    // the POS, recipes.
    ...(input.inventory ? [STOCK] : []),
  ];
}

export function staffNav(input: StaffNavInput): StaffNav {
  if (input.surface === 'pos') {
    return {
      primary: [LIVE, ORDERS, SETTLE, ...(input.staffPos ? [NEW_ORDER, TABLES] : [])],
      more: [...backOffice(input), MENU, SETTINGS],
      account: [],
    };
  }
  return {
    primary: [LIVE, ORDERS, SETTLE, ...(input.staffPos && input.canTakeOrders ? [NEW_ORDER, TABLES] : [])],
    more: [...backOffice(input), MENU, SETTINGS],
    account: [],
  };
}

/**
 * The counter's screens that do no server work of their own — each page only
 * mounts its client screen, which loads its data itself (and draws from what
 * this machine last saw while it does). The header prefetches these in full,
 * so tapping one is instant: one small render per screen when the POS opens,
 * renewed at most every five minutes (Next's cache for a full prefetch), and
 * the tap itself waits on nothing. Settle and the back-office pages read the
 * database on the server, so they keep the no-prefetch default
 * (lib/routing/surface.ts, prefetchByDefault) and show app/staff/loading.tsx
 * while they render.
 */
export const PREFETCHED_TABS: readonly string[] = [LIVE.href, ORDERS.href, NEW_ORDER.href, TABLES.href];

/** `pathname` already resolved for the surface (pass `toHref(href)` as href on
 * a subdomain). Settings matches any section under it; every other tab only
 * its own exact path, so Orders doesn't light up on New order. */
export function isActiveTab(pathname: string, href: string, settingsHref: string = SETTINGS_ROOT): boolean {
  if (href === settingsHref) return pathname === href || pathname.startsWith(`${href}/`);
  return pathname === href;
}
