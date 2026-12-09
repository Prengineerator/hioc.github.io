// Feature flags (XC-045) — lets us dark-launch the owner surface and toggle
// realtime/notifications without a redeploy dependency. Read from env with
// safe defaults; a flag is "on" unless explicitly set to 'false'/'0'/'off'.
//
// NEXT_PUBLIC_* flags are readable on the client (menu/checkout/status);
// server-only flags are read in Route Handlers.

function boolEnv(raw: string | undefined, dflt: boolean): boolean {
  if (raw === undefined || raw === '') return dflt;
  const v = raw.trim().toLowerCase();
  if (v === 'false' || v === '0' || v === 'off' || v === 'no') return false;
  if (v === 'true' || v === '1' || v === 'on' || v === 'yes') return true;
  return dflt;
}

export const flags = {
  // Owner dashboard dark-launch. Default ON so the surface is reachable by an
  // owner account; set NEXT_PUBLIC_FLAG_OWNER_DASHBOARD=false to hide it.
  ownerDashboard: boolEnv(process.env.NEXT_PUBLIC_FLAG_OWNER_DASHBOARD, true),
  // Realtime push (staff board + customer status). When off, surfaces fall
  // back to pure polling — the same path the poll-fallback uses on socket loss.
  realtime: boolEnv(process.env.NEXT_PUBLIC_FLAG_REALTIME, true),
  // Notifications engine. When off, transitions still record events but no
  // send is attempted/logged (useful before a provider is chosen).
  notifications: boolEnv(process.env.FLAG_NOTIFICATIONS, true),
  // Staff POS-lite order entry (POS-1). Default ON so the counter-tablet
  // "New order" surface is reachable by a staff account; set
  // NEXT_PUBLIC_FLAG_STAFF_POS=false to dark it (hides the nav tab and the
  // /staff/orders/new screen renders a "not enabled" state).
  staffPos: boolEnv(process.env.NEXT_PUBLIC_FLAG_STAFF_POS, true),
  // The counter takes no orders until today's cash day is open, and a day left
  // open is counted and closed first (lib/cash/autoEnd.ts,
  // components/staff/CashDayGate.tsx). Default ON (owner request 2026-10-07);
  // NEXT_PUBLIC_FLAG_CASH_DAY_GATE=false lifts the lock (the day still ends at
  // 3 am on its own).
  cashDayGate: boolEnv(process.env.NEXT_PUBLIC_FLAG_CASH_DAY_GATE, true),
  // Table-QR scan-to-order (QR-1). Default OFF — dark-launched: the /t/<token>
  // scan-to-order surface renders a friendly "ask staff" screen (nothing else)
  // until NEXT_PUBLIC_FLAG_TABLE_QR=true. Guards the whole customer QR flow so
  // it can't leak before the tables + QR cards (QR-2) and pay-online path are
  // verified in the cafe.
  tableQr: boolEnv(process.env.NEXT_PUBLIC_FLAG_TABLE_QR, false),
  // Phase-5 staff attendance (ATT-1). Default OFF and it must stay off until
  // Gate 5A-i passes — the geofence radius and accuracy threshold have to be
  // tuned against what a phone actually reports inside THIS building, and
  // shipping untuned would refuse honest staff on day one, which is how a
  // feature like this loses the team's trust permanently. Set
  // NEXT_PUBLIC_FLAG_ATTENDANCE=true once the on-site session is done.
  attendance: boolEnv(process.env.NEXT_PUBLIC_FLAG_ATTENDANCE, false),
  // Staff Pool (docs/STAFF-POOL-SPEC.md): the "My pool" page and its menu link
  // on the staff app. Default OFF until the owner has run
  // supabase/2026-12-staff-pool.sql and set each person's amount; set
  // NEXT_PUBLIC_FLAG_STAFF_POOL=true to show it. The owner's Payroll screen is
  // not behind this: it only shows pool controls and works with or without
  // the SQL applied.
  staffPool: boolEnv(process.env.NEXT_PUBLIC_FLAG_STAFF_POOL, false),
  // Phase-6 POS rework (FLOW-1). Default OFF: it moves the Collect-payment step
  // out of a modal takeover and into a panel docked in the order pane, and the
  // owner verifies that on the real counter machine at Gate 6B before it becomes
  // the only path. Until then the modal flow ships alongside it, unchanged, so a
  // bad night is one env var away from being over. Set
  // NEXT_PUBLIC_FLAG_POS_V2=true to dock the payment step.
  posV2: boolEnv(process.env.NEXT_PUBLIC_FLAG_POS_V2, false),
  // VERIFY-1 — every CUSTOMER-placed order must carry a mobile number the
  // placer has verified over WhatsApp OTP, enforced server-side in
  // POST /api/orders. Staff orders at the counter are exempt by design.
  //
  // Default OFF, and it must stay off until a test OTP has been seen to arrive
  // on a real handset. The OTP rides the same WhatsApp channel the bill does,
  // and that channel is failing today (Meta #132001, template not found in the
  // sending number's account) — switching this on while the OTP cannot be
  // delivered would not tighten ordering, it would end it. Read on the server
  // as well as the client, so NEXT_PUBLIC_ on purpose: the checkout needs to
  // know whether to show the OTP step at all.
  verifiedOrders: boolEnv(process.env.NEXT_PUBLIC_FLAG_VERIFIED_ORDERS, false),
  // Phase-7 "Help me choose" suggestion engine (SUG-1). Default OFF: it must
  // stay dark until Gate 7A (every item has owner-confirmed traits) and Gate 7B
  // (offline eval ≥ 90% top-3 hit) pass. Gates /suggest, the home/menu entry
  // points and the owner Suggestions tab. NEXT_PUBLIC_ because the menu and
  // home pages decide client-side whether to show the entry banner.
  suggest: boolEnv(process.env.NEXT_PUBLIC_FLAG_SUGGEST, false),
  // Coffey add-ons & pairings (docs/COFFEY-ADDONS-PAIRINGS-SPEC.md §5): the
  // "Pairs well with your order" card on checkout. Default OFF = dark launch:
  // nothing shows until supabase/2026-10-coffey-addons-pairings.sql is applied
  // and the owner has skimmed the add-on traits. Then set
  // NEXT_PUBLIC_FLAG_CHECKOUT_PAIRINGS=true on Vercel and redeploy once. The
  // checkout decides client-side whether to render the card, hence NEXT_PUBLIC_.
  checkoutPairings: boolEnv(process.env.NEXT_PUBLIC_FLAG_CHECKOUT_PAIRINGS, false),
  // Phase-6 PIN operator switching (PIN-2/3). Default OFF (D6-7/R2): even with
  // an enrolled device, the lock screen stays dark and every staff route keeps
  // answering the classic session only, until this is explicitly turned on —
  // the mitigation the sprint plan names for "PIN-3 destabilises staff APIs"
  // (P2/R2). Read on the server too (middleware.ts, app/staff/layout.tsx
  // decide whether a session-less-but-enrolled request may even reach the
  // page), so NEXT_PUBLIC_ on purpose. Turning this on with OPERATOR_JWT_SECRET
  // unset or too short still shows nothing — see lib/api/operator.ts.
  pinSwitch: boolEnv(process.env.NEXT_PUBLIC_FLAG_PIN_SWITCH, false),
  // Inventory (docs/INVENTORY-SPEC.md): stock items, "Request stock", assign →
  // pick → verify at the POS with expiry dates, recipes, and usage taken off
  // stock when an order completes. Default OFF: until the owner has entered
  // the stock items and recipes, every completed order would record a
  // shortfall against empty shelves. Gates the Stock tab and page, the
  // /api/inventory routes, and the completion hook — so it is read on the
  // server too, hence NEXT_PUBLIC_.
  inventory: boolEnv(process.env.NEXT_PUBLIC_FLAG_INVENTORY, false),
  // Inventory, sales side: whether a completed order takes its recipe usage
  // off stock. Needs `inventory` on too. Default OFF, so the Stock screen can
  // go live first and the team can enter items, opening counts and recipes
  // while sales leave stock alone; switched on ("flag-off day") once the
  // shelves and recipes are in. Shown on the Stock tab, hence NEXT_PUBLIC_.
  inventorySales: boolEnv(process.env.NEXT_PUBLIC_FLAG_INVENTORY_SALES, false),
  // Warehouse (docs/WAREHOUSE-SPEC.md): the owner's warehouse stock sheet,
  // "Request stock" filled from the warehouse (dispatch → in transit → counted
  // in at the POS → any difference settled by the owner), returns to the
  // warehouse, who delivers each transfer, and an alert to the owner when a
  // request is placed. Needs `inventory` on too. Default OFF: until
  // supabase/2026-11-warehouse.sql is applied and the owner has entered the
  // warehouse's opening stock, every dispatch would read as a shortfall.
  // Requests made while it is off stay store-room requests for good (the route
  // is fixed on the row). Gates the owner Warehouse page and its APIs, the
  // returns API, and which route a new request takes — read on the server and
  // by both screens, hence NEXT_PUBLIC_.
  warehouse: boolEnv(process.env.NEXT_PUBLIC_FLAG_WAREHOUSE, false),
  // HIOC Ritual — prepaid coffee passes (docs/COFFEE-PASS-SPEC.md): two plans
  // (7 cups for the price of 5 for a week, 7 for 6 over 30 days) sold on the
  // website and at the POS, and redeemed on either. Default OFF: the plans are
  // seeded inactive with placeholder prices and no drink is marked eligible
  // until the owner has made the §9 B decisions (prices, which drinks, a daily
  // cap, and the GST treatment confirmed with the CA) — switching it on before
  // then would put a half-configured product in front of paying customers.
  // Gates /ritual, the /api/passes and /api/owner/passes routes (404 while
  // off), the checkout and POS pass rows, and the owner Passes screen. Read on
  // the server too (every route guards on it), so NEXT_PUBLIC_ on purpose.
  coffeePass: boolEnv(process.env.NEXT_PUBLIC_FLAG_COFFEE_PASS, false),
  // Marketing agent (docs/MARKETING-AGENT-SPEC.md): /owner/marketing, the nav link
  // and /owner card, the customer WhatsApp opt-in card on the order confirmation,
  // and the nightly planner. Default OFF: nothing here may run before the migration
  // (supabase/2026-10-marketing-agent.sql) is applied, the WhatsApp templates are
  // approved and the owner has entered product costs. Even with this ON nothing is
  // SENT until the owner also switches Sending ON inside /owner/marketing (the
  // kill switch, default off). NEXT_PUBLIC_ because the nav, the owner page and the
  // order-confirmation card all decide client-side whether to render.
  marketing: boolEnv(process.env.NEXT_PUBLIC_FLAG_MARKETING, false),
  // Instant Coffee shop (docs/INSTANT-COFFEE-SHOP.md): /shop sells the jars
  // online (₹399 each; introductory offer 2 for ₹599 · 3 for ₹749; ₹49
  // shipping below 3 jars, free from 3), paid by Razorpay and shipped with
  // Shiprocket from /owner/shop. Default OFF: apply
  // supabase/2026-11-instant-coffee-shop.sql, set the Razorpay and Shiprocket
  // keys, and review the shop wording first (Shipping & Delivery, Refund &
  // Cancellation, Terms and Privacy switch to it with this flag). Gates /shop,
  // the /api/shop checkout, the "Shop" link in the header and the popup's
  // "Order online" button, and the owner nav entry (the owner page itself
  // stays reachable to check setup). NEXT_PUBLIC_ because the header and popup
  // decide client-side.
  shop: boolEnv(process.env.NEXT_PUBLIC_FLAG_SHOP, false),
  // First-party traffic tracking (docs/TRAFFIC-TRACKING.md): where visitors to
  // the ordering and Shop pages come from (linking site and utm_* tags), and
  // which of those visits end in an order, shown on Owner → Traffic. Default
  // ON: every write is best-effort, so until
  // supabase/2026-11-traffic-tracking.sql is applied nothing is recorded and
  // nothing breaks. NEXT_PUBLIC_FLAG_TRAFFIC_TRACKING=false stops the browser
  // sending page views and the checkout routes recording orders. NEXT_PUBLIC_
  // because the tracker runs in the browser.
  trafficTracking: boolEnv(process.env.NEXT_PUBLIC_FLAG_TRAFFIC_TRACKING, true),
  // Offers as phone notifications (docs/WEB-PUSH-SPEC.md): logged-in customers
  // opt in on the order page and Account → Profile, and the owner sends a
  // browser push from /owner/marketing → Push. Default OFF: apply
  // supabase/2026-11-web-push.sql and set NEXT_PUBLIC_VAPID_PUBLIC_KEY,
  // VAPID_PRIVATE_KEY and VAPID_SUBJECT first. While off, every push route,
  // /sw.js and the customer manifest answer 404 and every piece of push UI
  // renders nothing. NEXT_PUBLIC_ because the cards and the owner tab decide
  // client-side.
  webPush: boolEnv(process.env.NEXT_PUBLIC_FLAG_WEB_PUSH, false),
} as const;

export type FeatureFlags = typeof flags;
