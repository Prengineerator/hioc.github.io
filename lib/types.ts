// TypeScript mirror of the Supabase schema.
// Base tables live in supabase/schema.sql; the Phase-1 "Connected Ordering"
// additions live in supabase/phase1-migration.sql. Keep this file in EXACT
// sync with BOTH — do not let them drift (Phase-1 DoD, docs/PHASE-1-SPEC.md §0).

import type { CoffeePassTerms } from '@/lib/passes/types';

// ---------------------------------------------------------------------------
// Enums (supabase/schema.sql + phase1-migration.sql Sections 1–2, 8)
// ---------------------------------------------------------------------------

// Full fulfillment lifecycle. 'placed' is forward-compat (used when online
// payment gates an order before 'received', Phase 2); Phase-1 orders start at
// 'received'. Terminal states: 'completed', 'rejected', 'cancelled'.
export type OrderStatus =
  | 'placed'
  | 'received'
  | 'accepted'
  | 'preparing'
  | 'ready'
  | 'completed'
  | 'rejected'
  | 'cancelled';

export type OrderType = 'takeaway' | 'dine_in' | 'delivery';

// Which surface created an order (phase3-migration.sql §3, FND3-2). Existing
// rows backfill to 'customer_web'; the website checkout keeps writing it.
export type OrderChannel = 'customer_web' | 'staff_pos' | 'table_qr';

export type PaymentStatus =
  | 'unpaid'
  | 'payment_pending'
  | 'paid'
  | 'refunded'
  | 'partially_refunded';

// 'swiggy_dineout' / 'zomato_district': the diner paid inside that dining app,
// which settles to the café later (2026-10-aggregator-payments.sql).
export type PaymentMethod =
  | 'cash'
  | 'upi'
  | 'card'
  | 'online'
  | 'swiggy_dineout'
  | 'zomato_district';

// Who performed a lifecycle transition (order_status_events.actor_role).
export type ActorRole = 'customer' | 'staff' | 'owner' | 'system';

// profiles.role — 'owner' added in phase1-migration.sql §8, 'manager' in
// phase2-migration.sql §8 (FND-5: gates refunds and other sensitive actions).
export type UserRole = 'staff' | 'customer' | 'owner' | 'manager';

export type AddonSelectionType = 'single' | 'multi';

// Notifications (phase1-migration.sql §6).
export type NotificationChannel = 'whatsapp' | 'sms' | 'push' | 'email';
// 'bill' = the link-based e-bill (RCT-1/2), delivered on email + WhatsApp via the
// notification engine (sendBillNotification). Its handlers live alongside the
// status events: template name in adapters.ts, body/vars in templates.ts.
// 'feedback' = the post-order WhatsApp feedback request (30 min after
// completion, supabase/2026-10-order-feedback.sql). Logged in `notifications`
// exactly like every other event so the delivery-status webhook's receipts
// (delivered/read) apply to it too; its own conversation thread — replies,
// follow-ups, the owner's chat-back — lives in `feedback_messages`, not here.
export type NotificationEvent = 'accepted' | 'ready' | 'rejected' | 'cancelled' | 'bill' | 'feedback' | 'beanies';
// 'skipped' (BILL-3, migration 2026-08-bill-observability.sql) = deliberately not
// attempted, with the cause in `skip_reason` — distinguishes "no phone captured"
// or "channel not configured" from a send that was tried and failed.
// 'delivered' / 'read' (WA-4, 2026-08-notify-delivery.sql) come from Meta's status
// webhook and are the only two the handset can vouch for; 'sent' only ever meant
// "the provider's API accepted it". The ladder runs queued → sent → delivered →
// read and never runs backwards (app/api/webhooks/whatsapp/route.ts).
export type NotificationStatus =
  | 'queued'
  | 'sent'
  | 'failed'
  | 'skipped'
  | 'delivered'
  | 'read';

// store_settings.store_open_override (phase1-migration.sql §7).
export type StoreOpenOverride = 'auto' | 'force_open' | 'force_closed';

// ---------------------------------------------------------------------------
// Menu catalog
// ---------------------------------------------------------------------------

export interface MenuItemVariant {
  id: string;
  menu_item_id: string;
  label: string;
  price_inr: number;
  sort_order: number;
}

export interface AddonOption {
  id: string;
  addon_group_id: string;
  name: string;
  price_inr: number;
  sort_order: number;
  // Switched off for now, e.g. out of oat milk (2026-09-menu-switches.sql).
  // Optional: a row read before the migration is on.
  is_available?: boolean;
}

export interface AddonGroup {
  id: string;
  name: string;
  display_name: string;
  selection_type: AddonSelectionType;
  min_select: number;
  max_select: number;
  sort_order: number;
  options: AddonOption[];
}

export interface MenuItem {
  id: string;
  name: string;
  description: string;
  category: string;
  parent_category: string;
  is_veg: boolean;
  is_available: boolean;
  sort_order: number;
  // Phase-1 additions (migration §5):
  image_url: string; // '' when no photo uploaded (C6 placeholder)
  unavailable_until: string | null; // 86 auto-reenable; null = not snoozed (STF-032)
  // Optional owner-defined POS shortform (2026-07-menu-short-code migration).
  // Stored UPPERCASE, ^[A-Za-z0-9]{1,8}$; null when unset. Powers the staff
  // quick-add bar's top-priority code tiers; case-insensitively unique per item.
  short_code: string | null;
  // Sold only at the counter (2026-09-in-store-only migration): hidden from
  // every customer menu and refused on online/table-QR orders. Optional so a
  // row read before the migration still type-checks; use isInStoreOnly()
  // (lib/menu/inStore.ts), which also honours the in-store category.
  in_store_only?: boolean;
  // No GST on this item (2026-09-gst-exempt migration). Optional so a row
  // read before the migration still type-checks; absent = taxable.
  gst_exempt?: boolean;
  // Hidden by inventory because an ingredient ran out (2026-10-inventory
  // migration); cleared when stock returns or a person toggles availability.
  // Optional so a row read before the migration still type-checks.
  stock_out_auto?: boolean;
  // A HIOC Ritual pass can pay for this drink (2026-10-coffee-pass migration).
  // Optional so a row read before the migration still type-checks; absent = no.
  pass_eligible?: boolean;
  // Sold by the gram, e.g. coffee beans (2026-10-sell-by-weight migration):
  // each variant's price_inr is then the price PER KG and every order line
  // carries weight_grams (lib/menu/weight.ts). Optional so a row read before
  // the migration still type-checks; absent = sold by the unit.
  sold_by_weight?: boolean;
  created_at: string;
  updated_at: string;
  variants: MenuItemVariant[];
  addon_groups: AddonGroup[];
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export interface OrderPaymentPart {
  method: PaymentMethod;
  amount_inr: number;
  // Dining-app tenders only: the platform's booking / transaction ID
  // (order_payments.reference, 2026-10-aggregator-payments.sql).
  reference?: string | null;
}

export interface Order {
  id: string;
  order_number: number;
  customer_name: string;
  customer_phone: string;
  customer_email: string | null; // optional; used for the link-based e-bill (migration 2026-07-order-email)
  pickup_time: string; // DEPRECATED free-text (schema.sql); prefer pickup_slot_* below
  status: OrderStatus;
  subtotal_inr: number;
  notes: string;
  created_at: string;
  updated_at: string;
  // Phase-1 additions (migration §3):
  order_type: OrderType;
  promised_ready_at: string | null; // ETA set by staff on accept (STF-006)
  pickup_code: string | null; // shown to customer / verified at counter (CUS-056)
  pickup_slot_start: string | null; // structured slot (CUS-026)
  pickup_slot_label: string; // e.g. 'ASAP (~15 min)', '1:30 PM'
  tax_inr: number; // GST breakup (CUS-031)
  packaging_inr: number;
  discount_inr: number;
  total_inr: number | null; // subtotal + tax + packaging - discount
  payment_status: PaymentStatus;
  payment_method: PaymentMethod | null; // null until collected (STF-041)
  // POS4-1 split settlement: each tender, in the order taken. Only on
  // responses whose query embeds order_payments; empty/absent for a
  // single-method payment, where payment_method says it all.
  payments?: OrderPaymentPart[];
  reject_reason: string; // populated on rejected/cancelled (STF-003)
  version: number; // optimistic-concurrency guard (F1)
  // Phase-2 addition (migration §2): links an order to a customer account
  // (ACC-2/ACC-4). Null for guest checkout; backfilled on guest-claim by phone.
  user_id: string | null;
  // Phase-3 additions (phase3-migration.sql §3): dine-in channel + attribution.
  // NOTE: customer_email already exists above (link-based e-bill migration) — the
  // Phase-3 RCT-2 email-bill work reuses it rather than adding a column.
  channel: OrderChannel; // which surface created it (FND3-2)
  table_id: string | null; // dine-in table (FND3-1); null for takeaway/web
  table_label: string; // snapshot of the table label at order time (survives renames)
  created_by: string | null; // staff/manager/owner who punched a staff_pos order
  // Phase-4 addition (2026-08-counter-loyalty.sql): VAL-2/D4-3. Whose loyalty
  // account this order belongs to — server-derived from a VERIFIED phone, never
  // from a request body. Deliberately NOT user_id, which means "the session that
  // placed it" and stays null for staff orders. Null when nobody was matched.
  customer_user_id: string | null;
  // 2026-09-settle-adjustments.sql: settling for less/more than the total.
  // A shortfall is a settlement discount (revenue = total - this); extra is a
  // tip, kept out of sales. The reason is required when either is non-zero.
  // Optional so rows read before the migration (and older fixtures) compile.
  settle_discount_inr?: number;
  tip_inr?: number;
  settle_reason?: string;
  // 2026-09-pickup-reminder.sql: when staff last resent the "order ready"
  // WhatsApp. Optional — absent until the migration is applied.
  pickup_reminded_at?: string | null;
  // 2026-10-coffee-pass.sql. 'coffee_pass' = the SALE of a pass (one line, no
  // kitchen ticket); everything else is 'menu'. pass_discount_inr is what pass
  // cups covered on this order, kept apart from discount_inr (coupon + points)
  // so reports never count prepaid drinks as a marketing discount:
  //   total_inr = subtotal_inr + tax_inr + packaging_inr - discount_inr - pass_discount_inr
  // Optional so rows read before the migration (and older fixtures) compile;
  // absent = 'menu' / 0.
  order_kind?: 'menu' | 'coffee_pass';
  pass_discount_inr?: number;
  // 2026-10-item-offers.sql: the part of discount_inr that is a multi-buy offer
  // (lib/orders/offers.ts), so the bill can show it as its own row. Inside
  // discount_inr, so the total formula above is unchanged. Absent = 0.
  offer_discount_inr?: number;
  // 2026-11-spend-offers.sql: the offer row's label when a spend offer ("spend
  // ₹1099, get a jar at ₹49") is on the bill (a multi-buy label is read off the
  // lines), and the spend offers live on the bill's items when it was priced,
  // re-checked on every correction. Absent = none.
  offer_name?: string | null;
  spend_offers?: unknown;
  // 2026-11-manual-discount.sql: the rupees a manager or the owner took off at
  // the POS (lib/orders/manualDiscount.ts), why, and who. Inside discount_inr
  // like the offer, so the total formula above is unchanged. Absent = 0 / ''.
  manual_discount_inr?: number;
  manual_discount_reason?: string;
  manual_discount_by?: string | null;
  // 2026-11-paid-order-changes.sql: a PAID dine-in bill changed afterwards
  // (lib/orders/paidChange.ts). balance_due_inr is the difference still to
  // settle — > 0 the customer owes it, < 0 the café gives it back, 0 nothing
  // outstanding. paid_amended_at is when the paid bill was first changed.
  // Optional: absent before the migration (= 0 / null).
  balance_due_inr?: number;
  paid_amended_at?: string | null;
}

export interface OrderItemAddon {
  id: string;
  order_item_id: string;
  addon_option_id: string | null;
  group_name_snapshot: string;
  option_name_snapshot: string;
  price_inr_snapshot: number;
}

export interface OrderItem {
  id: string;
  order_id: string;
  menu_item_id: string | null;
  variant_id: string | null;
  name_snapshot: string;
  variant_label_snapshot: string;
  price_inr_snapshot: number;
  quantity: number;
  line_total_inr: number;
  special_instructions: string; // per-line note (CUS-021); snapshotted (migration §5)
  // GST-exempt snapshot taken at sale time (2026-09-gst-exempt); absent on
  // rows read before the migration = taxable.
  gst_exempt?: boolean;
  // 2026-10-coffee-pass.sql: units of this line paid with a pass cup and the
  // rupees they covered; coffee_pass_plan_id is set on the single line of a
  // pass-sale order (menu_item_id is null there). Optional = 0 / null.
  pass_drinks?: number;
  pass_covered_inr?: number;
  coffee_pass_plan_id?: string | null;
  // The terms that pass was sold with (see CoffeePassTerms); the trigger that
  // issues the pass reads them. Null/absent on any other line.
  coffee_pass_terms?: CoffeePassTerms | null;
  // 2026-10-sell-by-weight.sql: grams in ONE unit of a sold-by-weight line
  // (quantity counts the bags); price_inr_snapshot is already that weight's
  // price. Null/absent on every by-the-unit line.
  weight_grams?: number | null;
  // 2026-10-item-offers.sql: the multi-buy offer the line was sold under (a
  // snapshot of menu_offers: id, name, what 1, 2, 3 … units cost together) and
  // one unit's price before add-ons. Null/absent on every line with no offer.
  offer_id?: string | null;
  offer_name?: string | null;
  offer_prices?: number[] | null;
  offer_unit_inr?: number | null;
  addons: OrderItemAddon[];
  // Phase-3 additions (phase3-migration.sql §4, FND3-4): a wrongly punched line
  // is VOIDED, never deleted — kept for audit; excluded from totals server-side.
  voided: boolean;
  void_reason: string;
  voided_by: string | null;
  voided_at: string | null;
}

// ---------------------------------------------------------------------------
// Order lifecycle event log (migration §4) — one row per transition (F1).
// ---------------------------------------------------------------------------

export interface OrderStatusEvent {
  id: string;
  order_id: string;
  from_status: OrderStatus | null; // null for the initial 'received' event
  to_status: OrderStatus;
  actor_id: string | null; // null for customer/system actions
  actor_role: ActorRole;
  reason: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Notifications delivery log (migration §6) — F4.
// ---------------------------------------------------------------------------

export interface NotificationRecord {
  id: string;
  order_id: string;
  channel: NotificationChannel;
  event: NotificationEvent;
  status: NotificationStatus;
  provider_ref: string;
  error: string;
  /** Why a 'skipped' row was not attempted, e.g. 'no_phone' | 'not_configured:WHATSAPP_TPL_BILL'. */
  skip_reason: string;
  attempts: number;
  sent_at: string | null;
  /**
   * WA-4 (2026-08-notify-delivery.sql): Meta's delivery receipts. `sent_at` is
   * when WE handed the message over; these two are when the handset confirmed
   * it arrived and when it was opened. Null means no receipt — which is not the
   * same claim as "not delivered" (email sends and every pre-webhook row are
   * null too).
   */
  delivered_at: string | null;
  read_at: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Store settings (migration §7) — singleton config row (O5).
// ---------------------------------------------------------------------------

// One weekly window; a day may have several. Times are 'HH:MM' 24h local (IST).
// 'close' may be '24:00' to mean midnight (matches CAFE_HOURS "10:00 AM–12:00 AM").
export interface OpeningHoursWindow {
  open: string;
  close: string;
}

// Keyed by 3-letter lowercase weekday: mon,tue,wed,thu,fri,sat,sun.
export type OpeningHours = Partial<Record<string, OpeningHoursWindow[]>>;

export interface StoreSettings {
  id: string;
  is_singleton: boolean;
  opening_hours: OpeningHours;
  holidays: string[]; // ISO dates, e.g. ['2026-08-15']
  last_order_cutoff_min: number;
  pickup_slot_len_min: number;
  pickup_slot_capacity: number; // 0 = unlimited
  default_prep_min: number;
  busy_buffer_min: number;
  accepting_orders: boolean;
  store_open_override: StoreOpenOverride;
  gst_percent: number;
  gst_inclusive: boolean;
  packaging_charge_inr: number;
  // POS4-3 (migration 2026-08-auto-print). Opposite defaults on purpose: the
  // kitchen always wants its ticket, most counters don't want paper on every
  // settle.
  auto_print_kot: boolean;
  auto_print_bill: boolean;
  // Post-order feedback (2026-10-order-feedback.sql). `feedback_delay_min` is
  // how long after an order completes the WhatsApp feedback request fires;
  // `google_review_url` is the link the "Loved it" follow-up offers (env
  // GOOGLE_REVIEW_URL, when set, overrides this — lib/feedback/reviewLink.ts).
  feedback_enabled: boolean;
  feedback_delay_min: number;
  google_review_url: string;
  // Take orders on the staff website (not an enrolled POS). Off by default —
  // only the POS takes orders (2026-09-staff-web-ordering.sql). Optional: a
  // row read before the migration has no such column and reads as off.
  staff_web_ordering?: boolean;
  // Size names not on sale right now, e.g. ['Extra Large']
  // (2026-09-hidden-sizes.sql, lib/menu/menuSwitches.ts). Optional: a row read
  // before the migration hides nothing.
  hidden_variant_labels?: string[];
  // Menu categories switched off for now (2026-09-menu-switches.sql).
  hidden_categories?: string[];
  updated_at: string;
}

export interface RoleChangeAudit {
  id: string;
  target_user: string;
  old_role: string | null;
  new_role: string;
  changed_by: string | null;
  changed_at: string;
}

// ---------------------------------------------------------------------------
// Analytics view row shapes (migration §10) — F5 / owner dashboard.
// ---------------------------------------------------------------------------

export interface DailySalesRow {
  sale_date: string; // 'YYYY-MM-DD' (IST)
  orders: number;
  revenue_inr: number;
  aov_inr: number;
}

export interface ItemSalesRow {
  menu_item_id: string | null;
  item_name: string;
  units_sold: number;
  revenue_inr: number;
}

export interface HourlyOrdersRow {
  dow: number; // 0 = Sunday
  hour_of_day: number;
  orders: number;
  revenue_inr: number;
}

export interface OrderDurationRow {
  order_id: string;
  order_date: string;
  accept_secs: number | null;
  prep_secs: number | null;
  fulfil_secs: number | null;
}

export interface RejectReasonRow {
  status: OrderStatus;
  reason: string;
  cnt: number;
}

// ===========================================================================
// PHASE 2 "Value & Retention" — mirrors supabase/phase2-migration.sql.
// ===========================================================================

// --- Payments & refunds (migration §3) -------------------------------------
export type RefundStatus = 'pending' | 'processed' | 'failed';

export interface Payment {
  id: string;
  order_id: string;
  gateway: string; // e.g. 'razorpay'
  gateway_order_id: string;
  gateway_payment_id: string;
  method: PaymentMethod | null;
  amount_inr: number;
  status: PaymentStatus;
  signature_ok: boolean;
  error: string;
  created_at: string;
  updated_at: string;
}

export interface Refund {
  id: string;
  payment_id: string;
  order_id: string;
  amount_inr: number;
  reason: string;
  status: RefundStatus;
  gateway_ref: string;
  created_by: string | null;
  created_at: string;
  processed_at: string | null;
}

// --- Accounts (migration §4) -----------------------------------------------
// The Phase-2 columns added to the Phase-1 `profiles` table.
export interface CustomerProfile {
  id: string;
  role: UserRole;
  name: string;
  phone: string;
  phone_verified: boolean;
  marketing_consent: boolean; // DPDP: marketing only, never gates transactional
  prefs: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Favorite {
  user_id: string;
  menu_item_id: string;
  created_at: string;
}

// --- Coupons & promotions (migration §5) -----------------------------------
export type CouponDiscountType = 'percent' | 'flat';

/** Where a coupon works (supabase/2026-11-shop-v2.sql). Absent before the migration = 'cafe'. */
export type CouponChannel = 'cafe' | 'shop' | 'both';

export interface CouponScope {
  item_ids?: string[];
  category?: string[];
  /** Shop product ids; only meaningful for channel 'shop' or 'both'. Empty = every shop product. */
  shop_product_ids?: string[];
}

export interface Coupon {
  id: string;
  code: string;
  description: string;
  discount_type: CouponDiscountType;
  discount_value: number; // percent (0-100) or ₹
  min_order_inr: number;
  max_discount_inr: number; // 0 = no cap
  scope: CouponScope; // empty = whole menu
  valid_from: string | null;
  valid_to: string | null;
  usage_limit: number; // 0 = unlimited
  per_user_limit: number; // 0 = unlimited
  is_auto: boolean;
  active: boolean;
  created_at: string;
  // Marketing agent (supabase/2026-10-marketing-agent.sql). Absent on a database
  // that has not applied it, so both are optional: undefined = no campaign, no lock.
  campaign_id?: string | null; // the marketing campaign that issued this per-recipient code
  assigned_phone?: string | null; // E.164; only that phone's VERIFIED account may redeem it
  // Shop v2 (supabase/2026-11-shop-v2.sql). Absent on a database without it: undefined = 'cafe'.
  channel?: CouponChannel;
}

export interface CouponRedemption {
  id: string;
  coupon_id: string;
  // Left `string` (not nullable) so existing café readers keep compiling; since the
  // shop-v2 migration a shop redemption has order_id null and shop_order_id set.
  order_id: string;
  shop_order_id?: string | null;
  phone?: string | null; // +91XXXXXXXXXX, lets a guest's per-customer limit be counted
  user_id: string | null;
  discount_inr: number;
  created_at: string;
}

export interface Announcement {
  id: string;
  title: string;
  body: string;
  image_url: string;
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}

// --- Loyalty (migration §6) ------------------------------------------------
export type LoyaltyTxType = 'earn' | 'redeem' | 'adjust' | 'reverse' | 'expire';

export interface LoyaltyAccount {
  user_id: string;
  points_balance: number;
  updated_at: string;
}

export interface LoyaltyTransaction {
  id: string;
  user_id: string;
  order_id: string | null;
  shop_order_id?: string | null;
  type: LoyaltyTxType;
  points: number; // signed: +earn / -redeem
  note: string;
  created_at: string;
}

export interface LoyaltyConfig {
  id: string;
  is_singleton: boolean;
  points_per_inr: number;
  inr_per_point: number;
  min_redeem_points: number;
  max_redeem_pct: number; // cap redemption at % of bill
  points_expiry_days: number; // 0 = never
  enrolled_by_default: boolean;
  updated_at: string;
}

// --- Reviews (migration §7) ------------------------------------------------
export interface Review {
  id: string;
  order_id: string;
  menu_item_id: string | null; // null = overall order rating
  user_id: string | null; // null = guest via order link
  rating: number; // 1-5
  comment: string;
  staff_response: string;
  responded_at: string | null;
  hidden: boolean;
  created_at: string;
}

// --- Phase-2 analytics view rows (migration §10) ---------------------------
export interface CustomerStatsRow {
  user_id: string;
  orders: number;
  revenue_inr: number;
  aov_inr: number;
  first_order_at: string;
  last_order_at: string;
}

export interface NewVsReturningRow {
  order_date: string;
  new_customers: number;
  returning_customers: number;
}

export interface PaymentMixRow {
  method: string;
  payments: number;
  collected_inr: number;
  refunded_inr_total: number;
}

export interface CouponPerformanceRow {
  code: string;
  redemptions: number;
  discount_given_inr: number;
}

export interface ReviewSummaryRow {
  review_date: string;
  menu_item_id: string | null;
  reviews: number;
  avg_rating: number;
}

// ---------------------------------------------------------------------------
// Post-order feedback (supabase/2026-10-order-feedback.sql).
// NOTE: token_hash is intentionally OMITTED from FeedbackRequest — like
// tables.qr_token / pos_devices.token_hash, it must never reach a client.
// Server routes select an explicit column list excluding it; only the
// /feedback/[token] page's own lookup hashes an incoming token to match it.
// ---------------------------------------------------------------------------

export type FeedbackRequestStatus = 'pending' | 'sent' | 'skipped' | 'failed';
export type FeedbackRatingSource = 'whatsapp_button' | 'web_form';
export type FeedbackThreadStatus = 'open' | 'in_progress' | 'resolved';

export interface FeedbackRequest {
  id: string;
  order_id: string;
  phone: string;
  customer_name: string;
  scheduled_for: string;
  claimed_at: string | null;
  sent_at: string | null;
  status: FeedbackRequestStatus;
  skip_reason: string;
  provider_ref: string;
  rating: number | null;
  rating_source: FeedbackRatingSource | null;
  responded_at: string | null;
  thread_status: FeedbackThreadStatus;
  owner_notes: string;
  assignee_id: string | null;
  unread: boolean;
  last_inbound_at: string | null;
  created_at: string;
  updated_at: string;
}

export type FeedbackMessageDirection = 'in' | 'out';

export interface FeedbackMessage {
  id: string;
  request_id: string | null;
  order_id: string | null;
  phone: string;
  direction: FeedbackMessageDirection;
  body: string;
  button_payload: string;
  wa_message_id: string | null;
  status: '' | 'queued' | 'sent' | 'failed';
  error: string;
  sent_by: string | null;
  created_at: string;
}

export interface WhatsappOptOut {
  phone: string;
  opted_out_at: string;
  source: string;
}

// ===========================================================================
// PHASE 3 "Dine-In & Counter Ops" — mirrors supabase/phase3-migration.sql.
// ===========================================================================

// --- Tables registry (migration §2) ----------------------------------------
// NOTE: qr_token is intentionally OMITTED from this shape — it must never reach
// an unauthenticated client. Server routes select an explicit column list
// excluding it, and match /t/<token> server-side (service role).
export interface Table {
  id: string;
  label: string;
  zone: string; // '' = none
  capacity: number; // 0 = unspecified
  is_active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

// --- Order corrections (migration §5) --------------------------------------
// Open enum: 'change_table'/'comp' reserved; rounds would attach here if the
// service model ever changes (docs/PHASE-3-SPEC.md §7).
export type AmendmentKind = 'void_item' | 'change_table' | 'comp';

export interface OrderAmendment {
  id: string;
  order_id: string;
  staff_id: string | null; // manager for gated actions
  kind: AmendmentKind;
  payload: Record<string, unknown>; // { order_item_id, reason, ... }
  created_at: string;
}

// --- Cash management (migration §6) ----------------------------------------
export type CashDayStatus = 'open' | 'closed';

// Denomination → count, e.g. { "500": 3, "200": 5, "10": 12 }. Totals are always
// derived from this server-side, never typed (OPS-2).
export type CashDenoms = Record<string, number>;

export interface CashDay {
  id: string;
  business_date: string; // 'YYYY-MM-DD' (IST business date)
  status: CashDayStatus;
  opened_by: string | null;
  opened_at: string;
  opening_denoms: CashDenoms;
  opening_total_inr: number;
  closed_by: string | null; // sign-off (manager by default)
  closed_at: string | null;
  closing_denoms: CashDenoms;
  counted_total_inr: number;
  expected_cash_inr: number; // opening + Σ cash settles − Σ cash refunds
  over_short_inr: number; // counted - expected (signed)
  notes: string;
  // --- Open → Close → Handover (supabase/2026-09-cash-day-handover.sql). All
  // null/empty on a day closed before that migration. ---
  open_expected_total_inr: number | null; // float left at the previous close
  open_variance_inr: number | null; // opening_total_inr - open_expected_total_inr
  open_reason: string;
  close_reason: string; // why the drawer was over/short
  cash_sales_inr: number | null; // over [opened_at, closed_at], frozen at close
  cash_sales_count: number | null;
  cash_refunds_inr: number | null;
  cash_in_inr: number | null;
  cash_out_inr: number | null;
  upi_inr: number | null; // information only, never in the drawer math
  card_inr: number | null;
  // Dining-app takings frozen at close (2026-10-aggregator-payments.sql).
  // Optional: read separately from the other columns (appTotalsFor), so a
  // database without them still serves the cash day.
  swiggy_dineout_inr?: number | null;
  zomato_district_inr?: number | null;
  // The day's store expenses (already inside cash_out_inr), frozen at close
  // (2026-10-cash-expenses.sql). Optional for the same reason as above.
  expenses_inr?: number | null;
  handover_inr: number | null; // cash taken out at close = counted - float left
  float_left_denoms: CashDenoms | null;
  float_left_total_inr: number | null;
  unpaid_count_at_close: number | null;
  unpaid_override_reason: string | null;
  reopened_at: string | null;
  reopened_by: string | null;
  reopen_reason: string | null;
  reopen_log: CashDayReopenEntry[];
}

export interface CashDayReopenEntry {
  at: string;
  by: string | null;
  reason: string;
  prev_closed_at: string | null; // the close this reopen undid
  prev_counted_inr: number | null;
  prev_handover_inr: number | null;
}

// --- Permission matrix (migration §7) --------------------------------------
// Sensitive-action keys, gated at 'staff' (staff-and-up) or 'manager'
// (manager-and-up). owner always passes; unknown keys fail closed to manager —
// both enforced in lib/permissions.ts (FND3-6), not the DB.
// Note there is deliberately no 'attendance_punch' key — clocking in/out is
// gated on a valid staff session only. See lib/permissions.ts and
// docs/SECURITY-PLAYBOOK.md A-4 for why adding one would be a mistake.
export type PermissionKey =
  | 'pos_order_entry'
  | 'settle_payment'
  | 'menu_edit'
  | 'cash_day_open'
  | 'void_line'
  // Settle → Edit order (2026-10-settle-edit-order.sql): lower a quantity or
  // remove a line on an unpaid bill, with a reason. Manager unless the owner opens it.
  | 'settle_edit_order'
  | 'comp_order'
  | 'refund'
  | 'cash_day_close'
  | 'cash_expense'
  | 'attendance_edit'
  | 'attendance_approve'
  | 'leave_approve'
  // HIOC Ritual (2026-10-coffee-pass.sql): sell a pass at the counter (staff);
  // extend a pass or give a cup back (manager). Plans and eligibility are
  // owner-only and have no key.
  | 'pass_sell'
  | 'pass_manage';

export type PermissionMinRole = 'staff' | 'manager';

export interface RolePermission {
  permission_key: PermissionKey;
  min_role: PermissionMinRole;
  updated_by: string | null;
  updated_at: string;
}

// --- Phase-3 analytics view rows (migration §9) ----------------------------
export interface ChannelMixRow {
  channel: OrderChannel;
  order_type: OrderType;
  orders: number;
  revenue_inr: number;
  avg_ticket_inr: number;
}

export interface TableTurnoverRow {
  table_id: string | null;
  table_label: string;
  business_date: string;
  settled_orders: number;
  revenue_inr: number;
}

export interface StaffEntryStatsRow {
  staff_id: string | null;
  business_date: string;
  orders_entered: number;
  revenue_inr: number;
}

// --- Permission-change audit (migration §10) -------------------------------
// One row per owner edit to the permission matrix (FND3-6 AC: every flip is
// audited — which key changed, from what to what, by whom, when). Written by the
// owner-only permissions route; mirrors the Phase-1 role_change_audit style.
export interface PermissionChangeAudit {
  id: string;
  permission_key: PermissionKey;
  old_min_role: PermissionMinRole | null;
  new_min_role: PermissionMinRole;
  changed_by: string | null;
  changed_at: string;
}

// --- Phase 5: attendance & payroll (2026-08-attendance.sql) ----------------

/**
 * The singleton rule set: geofence config (read by the punch route) plus the
 * payroll rules (read by the salary engine).
 *
 * NEVER send this to a client. A staffer who knows the radius knows most of
 * what they need to beat it (SECURITY-PLAYBOOK A-3) — the punch response
 * carries only accept/refuse and the staffer's own distance.
 *
 * `store_lat`/`store_lng` are null until the owner sets them, and null means
 * punching is disabled rather than universally allowed.
 */
export interface AttendanceSettings {
  id: string;
  is_singleton: boolean;
  store_lat: number | null;
  store_lng: number | null;
  geofence_radius_m: number;
  max_accuracy_m: number;
  max_fix_age_sec: number;
  grace_period_min: number;
  late_marks_per_halfday: number;
  ot_threshold_min: number;
  ot_multiplier: number;
  auto_break_min: number;
  auto_break_after_min: number;
  half_day_min_minutes: number;
  absent_below_minutes: number;
  auto_close_grace_min: number;
  max_session_hours: number;
  location_retention_days: number;
  /** How many days off one person may hold in a single week (LEAVE). */
  max_leave_days_per_week: number;
  /**
   * NET-1 — the cafe's public IPs, as literals or CIDR ranges. EMPTY MEANS THE
   * CHECK IS OFF, not "refuse everything": an owner who has not configured this
   * gets no flags rather than a sheet full of warnings. Never sent to a staff
   * client (A-3) — knowing the allowlist is knowing what to spoof.
   */
  store_networks: string[];
  updated_by: string | null;
  updated_at: string;
  // 2026-09-cash-counts.sql — optional so a DB without the migration still type-checks.
  cash_count_required?: boolean;
  cash_count_tolerance_inr?: number;
}

/** Effective-dated so a raise never rewrites what an earlier month was paid at. */
export interface StaffEmployment {
  id: string;
  user_id: string;
  monthly_salary_inr: number;
  contracted_hours_per_day: number;
  shift_start_time: string; // 'HH:MM:SS'
  shift_end_time: string;
  weekly_off_dow: number | null; // 0 = Sunday .. 6 = Saturday
  effective_from: string; // ISO date
  effective_to: string | null; // null = still in effect
  created_by: string | null;
  created_at: string;
}

export type AttendanceStatus = 'open' | 'closed' | 'auto_closed' | 'void';
/** 'manual' entries are owner-entered and must never render as verified punches. */
export type AttendanceSource = 'punch' | 'manual';
export type PunchType = 'in' | 'out';

/** GEO-2 integrity signals. Informational — a flag never blocks a punch. */
export type AttendanceFlag =
  | 'low_confidence'
  | 'static_coords'
  | 'impossible_travel'
  | 'implausible_accuracy'
  | 'auto_closed'
  // NET-1 — the punch did not arrive over one of the cafe's configured
  // networks, or arrived with no usable client IP. Informational like every
  // other flag here: it never blocks a punch (see lib/attendance/network.ts).
  | 'off_network';

export interface AttendanceSession {
  id: string;
  user_id: string;
  /** Derived by DB trigger from clock_in_at in IST — never supplied by a caller. */
  business_date: string;
  clock_in_at: string;
  clock_in_lat: number | null;
  clock_in_lng: number | null;
  clock_in_accuracy_m: number | null;
  clock_in_distance_m: number | null;
  clock_out_at: string | null;
  clock_out_lat: number | null;
  clock_out_lng: number | null;
  clock_out_accuracy_m: number | null;
  clock_out_distance_m: number | null;
  status: AttendanceStatus;
  source: AttendanceSource;
  flags: AttendanceFlag[];
  approved_by: string | null;
  approved_at: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
}

/** A refused punch. Recorded so a refusal is learnable, by both owner and staffer. */
export interface AttendancePunchAttempt {
  id: string;
  user_id: string;
  punch_type: PunchType;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  distance_m: number | null;
  reason: string;
  created_at: string;
}

export interface AttendanceEdit {
  id: string;
  session_id: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  reason: string;
  edited_by: string | null;
  edited_at: string;
}

export type PayrollRunStatus = 'draft' | 'finalized' | 'reversed';

export interface PayrollRun {
  id: string;
  period_start: string;
  period_end: string;
  /**
   * Whose run it is — payroll is finalized per staffer
   * (supabase/2026-11-payroll-per-staff.sql). Null only on reversed history.
   */
  user_id: string | null;
  status: PayrollRunStatus;
  /** The rules and rates actually used, frozen at finalize (PAY-4). */
  rules_snapshot: Record<string, unknown>;
  generated_by: string | null;
  generated_at: string;
  finalized_at: string | null;
  reversed_at: string | null;
  reversal_reason: string | null;
}

// --- Phase 5: weekly leave planning (2026-08-leave-planning.sql) -----------

export type LeaveStatus = 'requested' | 'approved' | 'declined' | 'withdrawn';

/**
 * One requested day off. `week_start` is always a Monday and `leave_date` is
 * always Mon–Fri inside that week — both enforced by CHECK constraints, since
 * a row that violates either would put the roster and payroll into
 * disagreement about the same date.
 */
export interface LeaveRequest {
  id: string;
  user_id: string;
  week_start: string;
  leave_date: string;
  status: LeaveStatus;
  reason: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string;
  created_at: string;
  updated_at: string;
}

export type LeaveReminderKind = 'staff_submit' | 'manager_decide';

export interface LeaveReminderLog {
  id: string;
  user_id: string;
  week_start: string;
  kind: LeaveReminderKind;
  channel: 'whatsapp' | 'email' | 'inapp';
  sent_on: string;
  status: 'sent' | 'skipped' | 'failed';
  skip_reason: string;
  created_at: string;
}

export interface PayrollRunLine {
  id: string;
  run_id: string;
  user_id: string;
  monthly_salary_inr: number;
  contracted_hours_per_day: number;
  per_minute_paise: number;
  days_present: number;
  days_half: number;
  days_absent: number;
  days_off: number;
  days_paid_leave: number;
  worked_minutes: number;
  ot_minutes: number;
  late_marks: number;
  base_pay_inr: number;
  ot_pay_inr: number;
  /**
   * The late-mark deduction the owner CHOSE to take (0 when they didn't). The
   * proposed amount, taken or not, is in detail.proposed_deductions.
   */
  deductions_inr: number;
  /** Signed: advances/loans/corrections (D5-7). Negative reduces net pay. */
  adjustments_inr: number;
  /**
   * CC-5 (docs/PHASE-5-CASH-COUNTS.md): the approved cash-drawer shortage the
   * owner CHOSE to deduct (0 when they didn't), already reflected in
   * net_pay_inr (clamped at 0, never negative — see detail.deductions_clamped).
   */
  cash_shortage_inr: number;
  /**
   * Salary advance actually taken off in this finalized line (0/absent when
   * none). Needs payroll_run_lines.advance_inr (supabase/2026-11-staff-advances.sql);
   * absent on rows read before that column exists.
   */
  advance_inr?: number;
  /**
   * Staff Pool (supabase/2026-12-staff-pool.sql): pool amount added in this
   * finalized line, the withdrawal or F&F payout paid in it, and whether it was
   * the F&F payout. Absent on rows read before those columns exist.
   */
  pool_added_inr?: number;
  pool_paid_inr?: number;
  pool_ff?: boolean;
  net_pay_inr: number;
  detail: Record<string, unknown>;
}

/** A salary advance the owner gave a staffer (staff_advances; soft-deleted via removed_at). */
export interface StaffAdvance {
  id: string;
  user_id: string;
  amount_inr: number;
  /** IST calendar date, YYYY-MM-DD. */
  given_on: string;
  note: string;
  created_by: string | null;
  created_at: string;
  removed_at: string | null;
  removed_by: string | null;
}

/** Monthly pool amount, effective-dated (staff_pool_settings). */
export interface StaffPoolSetting {
  id: string;
  user_id: string;
  /** Whole rupees, 0 to 10000. */
  monthly_inr: number;
  /** First day of a month, YYYY-MM-DD. */
  effective_from: string;
  created_by: string | null;
  created_at: string;
}

/** One-off addition to a person's pool (staff_pool_entries; soft-deleted via removed_at). */
export interface StaffPoolEntry {
  id: string;
  user_id: string;
  amount_inr: number;
  /** IST calendar date, YYYY-MM-DD. */
  given_on: string;
  note: string;
  created_by: string | null;
  created_at: string;
  removed_at: string | null;
  removed_by: string | null;
}

export type StaffPoolEmergencyType = 'medical' | 'family' | 'accident' | 'other';
export type StaffPoolRequestStatus = 'requested' | 'approved' | 'declined' | 'withdrawn';

/** Emergency withdrawal request (staff_pool_requests). Paid = paid_run_id points at a finalized run. */
export interface StaffPoolRequest {
  id: string;
  user_id: string;
  amount_inr: number;
  emergency_type: StaffPoolEmergencyType;
  explanation: string;
  status: StaffPoolRequestStatus;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string;
  paid_run_id: string | null;
}

// ---------------------------------------------------------------------------
// Phase 6 · DEV-2/DEV-3 — enrolled counter machines
// (migration 2026-08-pos-devices.sql).
// ---------------------------------------------------------------------------

/**
 * A machine the owner has enrolled: the till, the back office laptop, the event
 * stand. Identity only — a device grants no authority of its own (see the
 * migration header). `token_hash` is intentionally NOT in this type: no route
 * ever selects it into application code except the one that looks a device up
 * BY it, and leaving it out means a careless `select *` cannot leak it into a
 * JSON response.
 */
export interface PosDevice {
  id: string;
  name: string;
  enrolled_by: string;
  enrolled_at: string;
  last_seen_at: string | null;
  /** Non-null = revoked. One-way; re-enrolling creates a fresh row. */
  revoked_at: string | null;
  // DEV-3 — null means "no opinion, use the store-level setting". Read with
  // `??`, never `||`: false is an answer.
  default_order_type: Extract<OrderType, 'takeaway' | 'dine_in'> | null;
  auto_print_kot: boolean | null;
  auto_print_bill: boolean | null;
}

/** The device's own view of itself, as the POS reads it at boot (DEV-3). */
export type PosDeviceContext = Pick<
  PosDevice,
  'id' | 'name' | 'default_order_type' | 'auto_print_kot' | 'auto_print_bill'
>;

// --- Phase 6 · PIN-1/5 (supabase/2026-08-staff-pins.sql) -------------------
// A staffer's PIN credential + lockout state. `pin_hash` is intentionally NOT
// in this type for the same reason PosDevice omits token_hash: no route ever
// selects it into application code except the one that verifies it, and
// leaving it out means a careless `select *` cannot leak it into a response.
export interface StaffPinState {
  user_id: string;
  failed_attempts: number;
  locked_until: string | null;
  set_by: string;
  updated_at: string;
}

export type PinAuditAction = 'set' | 'reset' | 'unlock';

/** One owner set/reset/unlock action (PIN-5) — never the PIN itself. */
export interface PinAudit {
  id: string;
  user_id: string;
  action: PinAuditAction;
  performed_by: string;
  performed_at: string;
}

/** One name+id an enrolled device's lock screen can offer as a tile (PIN-2) —
 * active staff who have a PIN set. Never carries PIN data. */
export interface OperatorOption {
  id: string;
  name: string;
}
