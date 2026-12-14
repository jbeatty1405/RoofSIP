import { createClient } from '@/app/_lib/supabase/server'
import { redirect } from 'next/navigation'
import Logo from '@/app/_components/Logo'
import NotificationBell from '@/app/_components/NotificationBell'
import SignOutButton from '@/app/_components/SignOutButton'
import MobileDrawer from '@/app/_components/MobileDrawer'
import NavLink from '@/app/_components/NavLink'
import BillingBanner from '@/app/_components/BillingBanner'
import HousesLoadedBeacon from '@/app/_components/HousesLoadedBeacon'
import { AD_TAGS_ON } from '@/app/_lib/adTags'

const NAV = [
  {
    href: '/dashboard',
    label: 'Dashboard',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>
      </svg>
    ),
  },
  {
    href: '/homeowners',
    label: 'Homeowners',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>
      </svg>
    ),
  },
  {
    href: '/notifications',
    label: 'Notifications',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
      </svg>
    ),
  },
  {
    href: '/settings',
    label: 'Settings',
    icon: (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
      </svg>
    ),
  },
]

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('subscription_status, stripe_subscription_id, billing_state, created_at')
    .eq('id', user.id)
    .single()
  if (profile?.subscription_status !== 'active') {
    // Only poll when checkout genuinely just completed and the webhook may still be
    // in flight. A lapsed subscription must NOT land here — it produces a spinner
    // that times out with no explanation. `reason=lapsed` renders a real message.
    if (profile?.stripe_subscription_id) {
      redirect(profile.billing_state === 'canceled' ? '/subscribe?reason=lapsed' : '/subscribe?success=true')
    }
    redirect('/subscribe')
  }

  const { count: unreadCount } = await supabase
    .from('notifications')
    .select('*', { count: 'exact', head: true })
    .eq('roofer_id', user.id)
    .eq('read', false)

  const unread = unreadCount ?? 0

  // "Houses loaded" ad event: only for accounts made in the last 60 days (the
  // ad test window), so existing customers never count as ad conversions.
  // Skipped entirely while no ad tags are configured.
  let housesLoaded = false
  const recent = profile?.created_at && Date.now() - new Date(profile.created_at).getTime() < 60 * 864e5
  if (AD_TAGS_ON && recent) {
    const { count } = await supabase
      .from('homeowners')
      .select('id', { count: 'exact', head: true })
      .eq('roofer_id', user.id)
    housesLoaded = (count ?? 0) > 0
  }

  return (
    <div className="min-h-screen bg-zinc-950 flex">
      {/* Desktop sidebar */}
      <aside className="hidden md:flex w-60 bg-zinc-900 border-r border-zinc-800 flex-col">
        <div className="px-5 py-5 border-b border-zinc-800 flex items-center justify-between">
          <Logo size="md" />
          <NotificationBell count={unread} />
        </div>
        <nav className="flex-1 p-3 flex flex-col gap-0.5 overflow-y-auto">
          {NAV.map(({ href, label, icon }) => (
            <NavLink
              key={href}
              href={href}
              label={label}
              icon={icon}
              badge={label === 'Notifications' ? unread : undefined}
            />
          ))}
        </nav>
        <div className="p-3 border-t border-zinc-800">
          <p className="text-xs text-zinc-600 px-3 mb-2 truncate">{user.email}</p>
          <SignOutButton />
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 flex flex-col min-h-screen overflow-hidden">
        {/* Mobile header */}
        <header className="md:hidden flex items-center justify-between px-4 py-3 bg-zinc-900 border-b border-zinc-800">
          <MobileDrawer unread={unread} email={user.email ?? ''} />
          <Logo size="sm" />
          <NotificationBell count={unread} />
        </header>

        <main className="flex-1 p-4 md:p-8 overflow-auto">
          {profile?.billing_state === 'past_due' && <BillingBanner />}
          <HousesLoadedBeacon userId={user.id} eligible={housesLoaded} />
          {children}
        </main>
      </div>
    </div>
  )
}
