import { SurfaceLink as Link } from '@/components/SurfaceLink';
import { flags } from '@/lib/flags';
import { StaffPool } from '@/components/staff/StaffPool';

export const dynamic = 'force-dynamic';

// Staff Pool (docs/STAFF-POOL-SPEC.md) — "My pool". The /staff/** layout already
// gates this behind getCounterActor(), and /api/pool/me only ever returns the
// signed-in person's own pool. Dark-launched behind NEXT_PUBLIC_FLAG_STAFF_POOL
// (default OFF) until the owner has applied the SQL and set the amounts.
export default function StaffPoolPage() {
  if (!flags.staffPool) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16 text-center">
        <h1 className="text-2xl font-bold text-charcoal">My pool is not enabled yet</h1>
        <Link
          href="/staff"
          className="mt-6 inline-flex rounded-md bg-tan-dark px-5 py-3 text-sm font-bold text-cream transition-colors hover:bg-tan-darker"
        >
          Back to Orders
        </Link>
      </div>
    );
  }
  return <StaffPool />;
}
