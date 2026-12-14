'use client'

import Script from 'next/script'
import { usePathname } from 'next/navigation'
import { useEffect, useRef } from 'react'
import { GOOGLE_ADS_ID, META_PIXEL_ID } from '@/app/_lib/adTags'

/**
 * Loads the Google Ads tag and Meta pixel, only when their IDs are set.
 * Every page counts as a landing visit for the retargeting audiences.
 */
export default function AdTags() {
  const pathname = usePathname()
  const first = useRef(true)

  // Client-side navigations don't reload the page, so report them by hand.
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    const w = window as unknown as { fbq?: (...a: unknown[]) => void; gtag?: (...a: unknown[]) => void }
    if (META_PIXEL_ID && w.fbq) w.fbq('track', 'PageView')
    if (GOOGLE_ADS_ID && w.gtag) w.gtag('event', 'page_view', { send_to: GOOGLE_ADS_ID })
  }, [pathname])

  return (
    <>
      {GOOGLE_ADS_ID ? (
        <>
          <Script src={`https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_ID}`} strategy="afterInteractive" />
          <Script id="gads-init" strategy="afterInteractive">
            {`window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}window.gtag=gtag;gtag('js',new Date());gtag('config','${GOOGLE_ADS_ID}');`}
          </Script>
        </>
      ) : null}
      {META_PIXEL_ID ? (
        <Script id="meta-pixel" strategy="afterInteractive">
          {`!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${META_PIXEL_ID}');fbq('track','PageView');`}
        </Script>
      ) : null}
    </>
  )
}
