import Link from 'next/link';

// "All rides | By route" switch shared by /rides and /routes.
export function RidesTabs({ active }: { active: 'all' | 'routes' }) {
  const tab = (href: string, label: string, on: boolean) => (
    <Link
      href={href}
      aria-current={on ? 'page' : undefined}
      className={`border-b-2 px-1 pb-2 ${
        on
          ? 'border-accent text-text'
          : 'border-transparent text-text-muted hover:text-text'
      }`}
    >
      {label}
    </Link>
  );
  return (
    <nav aria-label="Ride views" className="mt-4 flex gap-5 border-b border-border text-sm">
      {tab('/rides', 'All rides', active === 'all')}
      {tab('/routes', 'By route', active === 'routes')}
    </nav>
  );
}
