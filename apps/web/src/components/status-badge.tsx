'use client';

export function StatusBadge({ status }: { status: string }) {
  const upper = status.toUpperCase();
  let cls = 'bg-slate-100 text-slate-700 border-slate-200';
  if (
    upper === 'VERIFIED_SUCCESS' ||
    upper === 'SUCCESS' ||
    upper === 'ACTIVE' ||
    upper === 'HEALTHY' ||
    upper === 'PAID' ||
    upper === 'DELIVERED'
  ) {
    cls = 'bg-emerald-50 text-emerald-700 border-emerald-200';
  } else if (
    upper === 'PENDING' ||
    upper === 'CHECKOUT_READY' ||
    upper === 'CREATED' ||
    upper === 'TRIAL' ||
    upper === 'GRACE' ||
    upper === 'SANDBOX' ||
    upper === 'REVIEW_REQUIRED'
  ) {
    cls = 'bg-amber-50 text-amber-800 border-amber-200';
  } else if (
    upper === 'VERIFIED_FAILURE' ||
    upper === 'FAILED' ||
    upper === 'EXPIRED' ||
    upper === 'SUSPENDED' ||
    upper === 'CANCELED' ||
    upper === 'UNHEALTHY' ||
    upper === 'ERROR'
  ) {
    cls = 'bg-red-50 text-red-700 border-red-200';
  } else if (upper === 'LIVE') {
    cls = 'bg-indigo-50 text-indigo-700 border-indigo-200';
  }

  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium tracking-tight ${cls}`}
    >
      {status.replace(/_/g, ' ')}
    </span>
  );
}
