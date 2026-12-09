'use client';

// Staff header. It used to be one row of eight tabs plus the store badge,
// sound, counter mode, name/role, Lock and Logout, which wrapped and pushed
// options off-screen on a counter tablet. Now:
//   left   logo · the surface's tabs (POS: Live orders · Orders · Settle · New order ·
//          Tables; staff website: fewer tabs) + More ▾
//   right  open drawer (POS app only) · store pill · sound icon · counter-mode icon · account ▾
// The back-office pages (Cash, Expenses, Cash in / out, Attendance, Leave,
// Menu, Settings) live under "More"; name, role, Lock/Switch and Logout under
// the account menu. Below md
// everything folds into the drawer, with the sound icon kept in the bar
// because it is the one control a counter needs at a glance.
// Tab lists: lib/staff/staffNav.ts. Sound and counter mode: StaffShell.

import Image from 'next/image';
import { SurfaceLink as Link, useSurfaceHref } from '@/components/SurfaceLink';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { computeStoreOpenState, type StoreOpenState } from '@/lib/store/hours';
import type { StoreSettings } from '@/lib/types';
import { sameOpenState, STORE_BADGE_TICK_MS, storeBadgeTick } from '@/lib/staff/storeBadge';
import { flags } from '@/lib/flags';
import { logoutButtonLabel, logoutDestination } from '@/lib/staff/pinUi';
import { COUNTER_MODE_HREFS } from '@/lib/staff/newOrderWatch';
import { isActiveTab, PREFETCHED_TABS, staffNav, type StaffTab } from '@/lib/staff/staffNav';
import { NAV_SHORTCUTS } from '@/lib/staff/shortcuts';
import { finishNavigation, startNavigation, usePendingNavigation } from '@/lib/staff/navPending';
import { POS_REFRESH_EVENT } from '@/lib/staff/posRefresh';
import { clearSnapshots } from '@/lib/pos/localSnapshot';
import { clearAllDrafts } from '@/lib/pos/draftOrder';
import { resetOrdersFeed } from '@/lib/staff/ordersFeed';
import { isDesktopApp } from '@/lib/desktop/isDesktopApp';
import { SHOW_SHORTCUTS_EVENT, useRunPosRefresh } from '@/components/staff/PosShortcuts';
import { SETTINGS_ROOT } from '@/lib/staff/settingsNav';
import { useStaffShell } from '@/components/staff/StaffShell';
import { OpenDrawerButton } from '@/components/staff/OpenDrawerButton';
import { MenuRequestsBadge } from '@/components/staff/menu/MenuRequestsBadge';
import { MenuRequestsPanel } from '@/components/staff/menu/MenuRequestsPanel';
import { publishStaffMenuRequestsChanged } from '@/components/staff/menu/menuEvents';
import {
  invalidateSharedJson,
  sharedJson,
  STORE_CHANGED_EVENT,
  STORE_SETTINGS_MAX_AGE_MS,
  STORE_SETTINGS_URL,
} from '@/lib/pos/sharedJson';
import { REFOCUS_MIN_GAP_MS } from '@/lib/realtime/hooks';
import { useCancelMenuRequest } from '@/components/staff/menu/useCancelMenuRequest';
import { usePendingMenuRequests } from '@/components/staff/menu/usePendingMenuRequests';

const MENU_HREF = '/staff/menu';

export interface StaffPinControls {
  /** "Switch" once an operator is known, "Lock" beforehand (StaffPinOverlay
   * decides which — this component just renders the label it's given). */
  label: 'Switch' | 'Lock';
  onLock: () => void;
}

/** Closes a dropdown on an outside click or Escape. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
  return ref;
}

export function StaffHeader({
  userEmail,
  userName,
  role,
  pinControls,
}: {
  userEmail: string;
  userName?: string;
  role: string;
  /** PIN-2 — present only on an enrolled device with the flag on, inside the
   * desktop app (StaffPinOverlay decides all of that; this component only
   * renders the button when it's handed one). Omitted everywhere else, so
   * every other caller of StaffHeader is completely unaffected. */
  pinControls?: StaffPinControls;
}) {
  const pathname = usePathname();
  const router = useRouter();
  // usePathname() reports the BROWSER's path, which on staff.hioc.in is
  // '/orders' while the tab href is '/staff/orders'. Compare like with like or
  // no tab ever highlights on the subdomain.
  const toHref = useSurfaceHref();
  const shell = useStaffShell();
  const roleLabel = role ? role.charAt(0).toUpperCase() + role.slice(1) : '';
  const displayName = userName || userEmail || 'Signed in';
  const [openState, setOpenState] = useState<StoreOpenState | null>(null);
  const [menuOpen, setMenuOpen] = useState(false); // phone drawer
  const [moreOpen, setMoreOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  const closeAccount = useCallback(() => setAccountOpen(false), []);
  const moreRef = useDismiss(moreOpen, closeMore);
  const accountRef = useDismiss(accountOpen, closeAccount);
  // The list behind the Menu badge: in the bar (md+) or inline in the phone drawer.
  const [pendingOpen, setPendingOpen] = useState<'bar' | 'drawer' | null>(null);
  const closePending = useCallback(() => setPendingOpen(null), []);
  // The screen a tap (or a shortcut) is on its way to: the tab lights up and a
  // bar runs under the header from the tap until the screen is there.
  const navigatingTo = usePendingNavigation();
  const runRefresh = useRunPosRefresh();
  const [refreshing, setRefreshing] = useState(false);
  // Screen keys are Ctrl+letter in the desktop app, Alt+letter in a browser
  // (lib/staff/shortcuts.ts). Read after mount: the bridge is client-only.
  const [navMod, setNavMod] = useState<'Ctrl' | 'Alt' | null>(null);
  useEffect(() => {
    setNavMod(isDesktopApp() ? 'Ctrl' : 'Alt');
  }, []);

  // Counter mode keeps only what the counter works from, and no More menu.
  // POS vs staff website (lib/staff/staffNav.ts); counter mode then keeps only
  // what the counter works from, and no More menu.
  const nav = staffNav({
    surface: shell.surface,
    canTakeOrders: shell.canTakeOrders,
    staffPos: flags.staffPos,
    attendance: flags.attendance,
    inventory: flags.inventory,
    coffeePass: flags.coffeePass,
    staffPool: flags.staffPool,
    canManageCash: role === 'manager' || role === 'owner',
  });
  const primary = shell.counterMode ? nav.primary.filter((t) => COUNTER_MODE_HREFS.includes(t.href)) : nav.primary;
  const more = shell.counterMode ? [] : nav.more;
  const active = (tab: StaffTab) => isActiveTab(pathname, toHref(tab.href), toHref(SETTINGS_ROOT));
  const moreActive = more.find(active);
  const tabTitle = (tab: StaffTab) => {
    const sc = NAV_SHORTCUTS.find((x) => x.href === tab.href);
    return sc && navMod ? `${tab.label} (${navMod}+${sc.letter})` : undefined;
  };
  // Marks the navigation as started; a tap on the screen already showing is not one.
  const onTabClick = (tab: StaffTab) => {
    if (!active(tab)) startNavigation(tab.href);
  };
  const tabPrefetch = (tab: StaffTab) => (PREFETCHED_TABS.includes(tab.href) ? true : undefined);
  // Menu changes waiting for the owner: a badge button beside "More" (where the
  // Menu entry hides) and on the entry itself, opening the list so a request can
  // be cancelled from anywhere; a dot on the phone hamburger. One fetch for the
  // whole header, and only when a Menu entry is on show.
  const menuRequests = usePendingMenuRequests(more.some((t) => t.href === MENU_HREF));
  const pendingMenu = menuRequests.count;
  const cancelMenuRequest = useCancelMenuRequest(() => {
    void menuRequests.refresh();
    publishStaffMenuRequestsChanged(); // the Menu screen's own panel reloads
  });
  // A confirm dialog open inside the list owns Esc and the outside click.
  const pendingBusy = cancelMenuRequest.confirmTarget !== null;
  const pendingBarRef = useDismiss(pendingOpen === 'bar' && !pendingBusy, closePending);
  const pendingDrawerRef = useDismiss(pendingOpen === 'drawer' && !pendingBusy, closePending);
  const showMenuBadge = (tab: StaffTab) => tab.href === MENU_HREF && pendingMenu > 0;
  const menuPanel = (className: string) => (
    <MenuRequestsPanel
      requests={menuRequests.requests}
      viewer={menuRequests.viewer}
      canEditMenu={shell.canEditMenu}
      cancel={cancelMenuRequest}
      onClose={closePending}
      className={className}
    />
  );

  // S7: live "is the store taking orders" badge, doubling as a quick link to
  // /staff/settings/store. Best-effort — a failed fetch keeps the last state.
  // While the tab is visible the open state is re-derived from the held
  // settings every minute and the settings re-read every 5 minutes
  // (lib/staff/storeBadge.ts); also on a return to the tab, on F5, and at once
  // on 'hioc:store-changed'. It was every 15 s, visible or not, then every
  // minute: 60 function calls an hour for a pill that changes a few times a day.
  useEffect(() => {
    let cancelled = false;
    let lastLoad = 0;
    let settings: StoreSettings | null = null;
    const show = (next: StoreOpenState | null) => setOpenState((prev) => (sameOpenState(prev, next) ? prev : next));
    const load = () => {
      lastLoad = Date.now();
      void sharedJson<{ settings?: StoreSettings | null; openState?: StoreOpenState | null }>(
        STORE_SETTINGS_URL,
        STORE_SETTINGS_MAX_AGE_MS,
      ).then((data) => {
        if (cancelled || !data) return;
        settings = data.settings ?? null;
        show(data.openState ?? null);
      });
    };
    const visible = () => document.visibilityState === 'visible';
    const onReturn = () => {
      if (visible() && Date.now() - lastLoad >= REFOCUS_MIN_GAP_MS) load();
    };
    const onStoreChanged = () => {
      invalidateSharedJson(STORE_SETTINGS_URL);
      load();
    };
    load();
    const poll = setInterval(() => {
      if (!visible()) return;
      if (storeBadgeTick({ now: Date.now(), lastLoad, hasSettings: settings !== null }) === 'fetch') load();
      else if (settings) show(computeStoreOpenState(settings));
    }, STORE_BADGE_TICK_MS);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener(STORE_CHANGED_EVENT, onStoreChanged);
    window.addEventListener(POS_REFRESH_EVENT, load);
    return () => {
      cancelled = true;
      clearInterval(poll);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener(STORE_CHANGED_EVENT, onStoreChanged);
      window.removeEventListener(POS_REFRESH_EVENT, load);
    };
  }, []);

  // The refresh icon turns for a moment on every refresh, from this button or F5.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const onRefresh = () => {
      setRefreshing(true);
      if (t) clearTimeout(t);
      t = setTimeout(() => setRefreshing(false), 900);
    };
    window.addEventListener(POS_REFRESH_EVENT, onRefresh);
    return () => {
      window.removeEventListener(POS_REFRESH_EVENT, onRefresh);
      if (t) clearTimeout(t);
    };
  }, []);

  // PIN-2 — always clear BOTH credential types (whichever wasn't in use is a
  // no-op), then route to the PIN lock screen on a PIN counter or to the
  // classic sign-in everywhere else.
  async function handleLogout() {
    await Promise.allSettled([
      fetch('/api/device/operator', { method: 'DELETE' }),
      fetch('/api/auth/logout', { method: 'POST' }),
    ]);

    // What this machine kept for the screens (tables, orders, a half-punched
    // order) belongs to this shift: the next person starts from the server.
    clearSnapshots();
    clearAllDrafts();
    resetOrdersFeed();

    const { href, hardReload } = logoutDestination(Boolean(pinControls));
    if (hardReload) {
      // A full navigation re-runs getCounterActor()/getEnrolledDevice() on the
      // server and renders the LockScreen; a client push would reuse the cache.
      window.location.assign(toHref(href));
    } else {
      router.push(toHref(href));
    }
  }

  const logoutLabel = logoutButtonLabel(Boolean(pinControls));

  // Menus are per-navigation: a tapped link always lands on a closed menu.
  useEffect(() => {
    setMenuOpen(false);
    setMoreOpen(false);
    setAccountOpen(false);
    setPendingOpen(null);
    finishNavigation(); // the new screen is up
  }, [pathname]);

  // Nothing waiting any more (or the drawer shut): the list has nothing to show.
  useEffect(() => {
    if (pendingMenu === 0 || (pendingOpen === 'drawer' && !menuOpen)) setPendingOpen(null);
  }, [pendingMenu, pendingOpen, menuOpen]);

  const storePill = openState ? (
    <Link
      href="/staff/settings/store"
      title="Store status: tap to change"
      className={
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-bold transition-opacity hover:opacity-80 ' +
        (openState.acceptingOrders ? 'bg-[#e8f3ea] text-[#2f6b38]' : 'bg-surface text-tan-dark')
      }
    >
      <span
        aria-hidden
        className={'inline-block h-2 w-2 rounded-full ' + (openState.acceptingOrders ? 'bg-[#2f6b38]' : 'bg-tan-dark')}
      />
      {openState.acceptingOrders ? 'Open' : openState.reason === 'paused' ? 'Paused' : 'Closed'}
    </Link>
  ) : null;

  const soundLabel = !shell.soundOn
    ? 'Order alarm off: tap to turn on'
    : shell.soundReady
      ? 'Order alarm on: tap to turn off'
      : 'Tap to allow the order alarm sound';
  const soundButton = (
    <button
      type="button"
      onClick={shell.toggleSound}
      aria-pressed={shell.soundOn}
      aria-label={soundLabel}
      title={soundLabel}
      className={
        'relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md border text-lg transition-colors ' +
        (!shell.soundOn
          ? 'border-cream/30 text-cream/50 hover:text-cream'
          : shell.soundReady
            ? 'border-cream/30 hover:bg-cream/10'
            : 'border-amber-400 bg-amber-400/20')
      }
    >
      <span aria-hidden>{shell.soundOn ? '🔔' : '🔕'}</span>
      {shell.soundOn && !shell.soundReady ? (
        <span aria-hidden className="absolute -right-1 -top-1 h-3 w-3 rounded-full bg-amber-400" />
      ) : null}
    </button>
  );

  const counterLabel = shell.counterMode ? 'Exit counter mode' : 'Counter mode: full screen, screen stays on';
  const counterButton = (
    <button
      type="button"
      onClick={() => shell.setCounterMode(!shell.counterMode)}
      aria-pressed={shell.counterMode}
      aria-label={counterLabel}
      title={counterLabel}
      className={
        'flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-md border px-2.5 text-sm font-bold transition-colors ' +
        (shell.counterMode ? 'border-tan bg-tan text-charcoal' : 'border-cream/30 text-cream hover:bg-cream/10')
      }
    >
      <span aria-hidden>⛶</span>
      {shell.counterMode ? <span>Exit</span> : null}
    </button>
  );

  const refreshLabel = 'Refresh the data on screen (F5) — keeps the order you are punching';
  const refreshButton = (
    <button
      type="button"
      onClick={runRefresh}
      aria-label={refreshLabel}
      title={refreshLabel}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-cream/30 text-lg text-cream transition-colors hover:bg-cream/10"
    >
      <span aria-hidden className={'inline-block leading-none ' + (refreshing ? 'animate-spin' : '')}>
        ↻
      </span>
    </button>
  );
  const showShortcuts = () => window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT));

  const tabLabel = (tab: StaffTab) =>
    tab.href === '/staff' && shell.newOrderCount > 0 ? (
      <>
        {tab.label}
        <span className="ml-1.5 rounded-full bg-tan px-1.5 py-0.5 text-[11px] font-bold text-charcoal">
          {shell.newOrderCount}
        </span>
      </>
    ) : (
      tab.label
    );

  return (
    <header className="sticky top-0 z-40 bg-charcoal text-cream">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-5">
          <Image
            src="/images/logo-light.png"
            alt="HIOC. Staff"
            width={480}
            height={291}
            className="h-7 w-auto shrink-0 object-contain"
          />
          <nav className="hidden md:block" aria-label="Staff">
            <ul className="flex items-center gap-1 text-sm">
              {primary.map((tab) => (
                <li key={tab.href}>
                  <Link
                    href={tab.href}
                    prefetch={tabPrefetch(tab)}
                    onClick={() => onTabClick(tab)}
                    title={tabTitle(tab)}
                    aria-current={active(tab) ? 'page' : undefined}
                    aria-busy={navigatingTo === tab.href ? true : undefined}
                    className={
                      'flex min-h-[40px] items-center whitespace-nowrap rounded-md px-3 font-bold transition-colors ' +
                      (active(tab) || navigatingTo === tab.href
                        ? 'bg-cream/10 text-tan'
                        : 'text-cream/75 hover:bg-cream/5 hover:text-cream')
                    }
                  >
                    {tabLabel(tab)}
                  </Link>
                </li>
              ))}
              {more.length > 0 ? (
                <li>
                  <div ref={moreRef} className="relative">
                    <button
                      type="button"
                      onClick={() => setMoreOpen((v) => !v)}
                      aria-expanded={moreOpen}
                      aria-haspopup="menu"
                      className={
                        'flex min-h-[40px] items-center gap-1 whitespace-nowrap rounded-md px-3 font-bold transition-colors ' +
                        (moreActive ? 'bg-cream/10 text-tan' : 'text-cream/75 hover:bg-cream/5 hover:text-cream')
                      }
                    >
                      {moreActive ? moreActive.label : 'More'} <span aria-hidden>▾</span>
                    </button>
                    {moreOpen ? (
                      <ul
                        role="menu"
                        className="absolute left-0 top-full z-50 mt-1 min-w-[180px] rounded-md border border-cream/10 bg-charcoal py-1 shadow-lg"
                      >
                        {more.map((tab) => (
                          <li key={tab.href} role="none" className={showMenuBadge(tab) ? 'flex items-center pr-3' : undefined}>
                            <Link
                              href={tab.href}
                              role="menuitem"
                              onClick={() => onTabClick(tab)}
                              className={
                                (showMenuBadge(tab) ? 'flex-1 ' : '') +
                                'block px-4 py-2.5 text-sm font-bold ' +
                                (active(tab) ? 'text-tan' : 'text-cream/85 hover:bg-cream/5 hover:text-cream')
                              }
                            >
                              {tab.label}
                            </Link>
                            {showMenuBadge(tab) ? (
                              <MenuRequestsBadge
                                role="menuitem"
                                count={pendingMenu}
                                open={false}
                                onClick={() => {
                                  setMoreOpen(false);
                                  setPendingOpen('bar');
                                }}
                                className="min-h-[40px] px-1"
                              />
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </li>
              ) : null}
              {pendingMenu > 0 ? (
                <li>
                  <div ref={pendingBarRef} className="relative">
                    <MenuRequestsBadge
                      count={pendingMenu}
                      open={pendingOpen === 'bar'}
                      onClick={() => {
                        setMoreOpen(false);
                        setPendingOpen((v) => (v === 'bar' ? null : 'bar'));
                      }}
                      className="min-h-[40px] px-1"
                    />
                    {pendingOpen === 'bar' ? menuPanel('absolute right-0 top-full z-50 mt-1 w-[22rem] max-w-[calc(100vw-2rem)]') : null}
                  </div>
                </li>
              ) : null}
            </ul>
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* DRW-2: POS only, and only inside the POS app (the button checks). */}
          {shell.surface === 'pos' ? <OpenDrawerButton /> : null}
          <span className="hidden lg:inline-flex">{storePill}</span>
          {refreshButton}
          {soundButton}
          <span className="hidden md:inline-flex">{counterButton}</span>

          {/* Account menu — name, role, Lock/Switch, Logout. md+ only; the
              drawer carries them on a phone. */}
          <div ref={accountRef} className="relative hidden md:block">
            <button
              type="button"
              onClick={() => setAccountOpen((v) => !v)}
              aria-expanded={accountOpen}
              aria-haspopup="menu"
              title={userEmail}
              className="flex h-10 max-w-[180px] items-center gap-2 rounded-md border border-cream/30 px-2.5 text-sm hover:bg-cream/10"
            >
              <span
                aria-hidden
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-tan text-xs font-bold text-charcoal"
              >
                {displayName.charAt(0).toUpperCase()}
              </span>
              <span className="hidden truncate font-medium xl:inline">{displayName}</span>
              <span aria-hidden>▾</span>
            </button>
            {accountOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-full z-50 mt-1 w-60 rounded-md border border-cream/10 bg-charcoal p-3 shadow-lg"
              >
                <p className="truncate text-sm font-bold text-cream">{displayName}</p>
                {roleLabel ? <p className="text-[11px] uppercase tracking-wide text-cream/50">{roleLabel}</p> : null}
                {userEmail && userName ? <p className="truncate text-xs text-cream/50">{userEmail}</p> : null}
                <div className="mt-3 lg:hidden">{storePill}</div>
                {nav.account.length > 0 ? (
                  <ul className="mt-3 border-t border-cream/10 pt-2">
                    {nav.account.map((tab) => (
                      <li key={tab.href}>
                        <Link
                          href={tab.href}
                          role="menuitem"
                          className={
                            'block rounded-md px-2 py-2 text-sm font-bold ' +
                            (active(tab) ? 'text-tan' : 'text-cream/85 hover:bg-cream/5 hover:text-cream')
                          }
                        >
                          {tab.label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="mt-3 flex flex-col gap-1 border-t border-cream/10 pt-2">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAccountOpen(false);
                      showShortcuts();
                    }}
                    className="flex items-center justify-between rounded-md px-2 py-2 text-left text-sm font-bold text-cream/85 hover:bg-cream/5 hover:text-cream"
                  >
                    Keyboard shortcuts <span className="text-xs font-normal text-cream/50">F1</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => window.location.reload()}
                    title="Reloads the whole app. Use it if a screen is stuck; an order being punched is kept."
                    className="flex items-center justify-between rounded-md px-2 py-2 text-left text-sm font-bold text-cream/85 hover:bg-cream/5 hover:text-cream"
                  >
                    Reload app <span className="text-xs font-normal text-cream/50">Ctrl+R</span>
                  </button>
                </div>
                <div className="mt-3 flex flex-col gap-2">
                  {pinControls ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={pinControls.onLock}
                      className="min-h-[44px] rounded-md border border-tan/60 px-4 py-2 text-sm font-bold text-tan transition-colors hover:bg-tan hover:text-charcoal"
                    >
                      {pinControls.label}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleLogout}
                    className="min-h-[44px] rounded-md border border-cream/40 px-4 py-2 text-sm text-cream transition-colors hover:bg-cream hover:text-charcoal"
                  >
                    {logoutLabel}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* Phone hamburger (< md). */}
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            aria-controls="staff-mobile-menu"
            aria-label={menuOpen ? 'Close menu' : pendingMenu > 0 ? 'Open menu (menu changes waiting)' : 'Open menu'}
            className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-cream/30 text-cream md:hidden"
          >
            <span aria-hidden className="text-xl leading-none">
              {menuOpen ? '×' : '☰'}
            </span>
            {!menuOpen && pendingMenu > 0 ? (
              <span aria-hidden className="absolute -right-1 -top-1 h-3 w-3 rounded-full bg-tan" />
            ) : null}
          </button>
        </div>
      </div>

      {/* The alarm is on but the browser is blocking sound: say so on every
          page, not only when orders are waiting. Hidden when it is off on purpose. */}
      {shell.soundOn && !shell.soundReady ? (
        <button
          type="button"
          onClick={shell.toggleSound}
          className="flex min-h-[40px] w-full items-center justify-center gap-2 bg-amber-400 px-4 py-2 text-sm font-bold text-charcoal hover:bg-amber-300"
        >
          <span aria-hidden>🔔</span>
          <span>Order alarm is blocked by the browser. Tap here to turn it on.</span>
        </button>
      ) : null}

      {/* Phone drawer: every tab, then the controls, full-width tap targets. */}
      {menuOpen ? (
        <div id="staff-mobile-menu" className="border-t border-cream/10 px-4 pb-4 md:hidden">
          <nav aria-label="Staff">
            <ul className="flex flex-col gap-1 pt-3 text-sm">
              {[...primary, ...more, ...nav.account].map((tab) => {
                const link = (
                  <Link
                    href={tab.href}
                    prefetch={tabPrefetch(tab)}
                    onClick={() => onTabClick(tab)}
                    aria-current={active(tab) ? 'page' : undefined}
                    className={
                      (showMenuBadge(tab) ? 'flex-1 ' : '') +
                      'flex min-h-[44px] items-center rounded-md px-3 font-bold transition-colors ' +
                      (active(tab) ? 'bg-cream/10 text-tan' : 'text-cream/80 hover:bg-cream/5 hover:text-cream')
                    }
                  >
                    {tabLabel(tab)}
                  </Link>
                );
                return showMenuBadge(tab) ? (
                  <li key={tab.href}>
                    <div ref={pendingDrawerRef}>
                      <div className="flex items-center gap-1">
                        {link}
                        <MenuRequestsBadge
                          count={pendingMenu}
                          open={pendingOpen === 'drawer'}
                          onClick={() => setPendingOpen((v) => (v === 'drawer' ? null : 'drawer'))}
                          className="min-h-[44px] px-3"
                        />
                      </div>
                      {pendingOpen === 'drawer' ? menuPanel('mt-1') : null}
                    </div>
                  </li>
                ) : (
                  <li key={tab.href}>{link}</li>
                );
              })}
            </ul>
          </nav>

          <div className="mt-3 flex flex-col gap-3 border-t border-cream/10 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {counterButton}
              {storePill}
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex h-10 items-center rounded-md border border-cream/30 px-3 text-sm font-bold text-cream hover:bg-cream/10"
              >
                Reload app
              </button>
            </div>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 leading-tight" title={userEmail}>
                <div className="truncate text-xs font-medium text-cream">{displayName}</div>
                {roleLabel ? <div className="text-[10px] uppercase tracking-wide text-cream/50">{roleLabel}</div> : null}
              </div>
              <div className="flex shrink-0 gap-2">
                {pinControls ? (
                  <button
                    type="button"
                    onClick={pinControls.onLock}
                    className="min-h-[44px] rounded-md border border-tan/60 px-4 py-2 text-sm font-bold text-tan transition-colors hover:bg-tan hover:text-charcoal"
                  >
                    {pinControls.label}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={handleLogout}
                  className="min-h-[44px] rounded-md border border-cream/40 px-4 py-2 text-sm text-cream transition-colors hover:bg-cream hover:text-charcoal"
                >
                  {logoutLabel}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* A screen change on its way (see navPending): a bar under the header
          from the tap until the screen is up, so a tap never looks ignored. */}
      {navigatingTo ? (
        <div aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-cream/10">
          <div className="h-full w-1/3 animate-nav-progress bg-tan" />
        </div>
      ) : null}
    </header>
  );
}
